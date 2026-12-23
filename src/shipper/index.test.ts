import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publishOutcome, type Outcome } from '../hunt/results.js';
import { openProofLedger, recordVerdict, verifyLedger } from '../ledger.js';
import { planCalls } from '../night/limits.js';
import type { PlanCall } from '../tirion.js';
import type { Command } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { fixtureRepo, fixtureRunner, git, mutant, proposal, source, testPath } from './fixture.test-support.js';
import { runShip } from './index.js';
import { approvalId, shipInputs } from './prepare.js';
import type { Fetch } from './remote.js';
import type { GithubSettings } from './settings.js';

let root: string;
let settings: GithubSettings;
let scanned: string;
let ref: string | null;
let pushed: string[];
let branches: Map<string, string>;
let openedHeads: Map<string, number>;
let commandOutage: (request: Command) => boolean;
let fetchOutage: (url: URL, method: string | undefined) => Response | undefined;
let prs: number;
let losePush: boolean;
let losePR: boolean;
let statuses: string[];
let labels: string[];
let repoLabels: string[];
let loseLabel: boolean;
let stale: boolean;
let elapsed: number;
let writerCalls: number;
let writerFailure: 'provider' | 'timeout' | undefined;
let outOfScope: boolean;
let repairMode: 'unchanged' | 'survives' | 'reject' | undefined;
let reviewerCalls: number;
let issuesRead: number;
let confirmStatus: string[];
const secret = 'shipping-secret-for-tests';
const model = { profile: 'fixture', model: 'writer' };
const reviewer = { profile: 'fixture', model: 'reviewer' };
const fork = 'https://github.com/alice/project.git';
const review = { decision: 'approve', reason: 'Valid regression.', model: reviewer.model, promptHash: 'review', calls: [] } as const;

function scout(items: Survivor[]) {
  writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha: scanned,
    survivors: items.map((item) => ({ ...item, key: survivorKey(item) })) }));
}

async function approve(item: Survivor, text: string, promptHash = 'prompt') {
  const made = await proposal(join(root, 'repo'), item, text);
  const outcome: Outcome = { key: made.key, sha: scanned, target: settings.target, promptHash, verdict: 'approved',
    review: { ...review, calls: [] }, attempts: [{ number: 1, writer: { answer: null, tokens: null, subscription_covered_usd_micros: null },
      writerModel: model.model, review: { ...review, calls: [] }, verification: { verdict: 'accepted', failedCheck: null, evidence: 'Killed.' },
      patchSha256: createHash('sha256').update(made.patch).digest('hex') }] };
  const ledger = openProofLedger(settings.stateDir);
  try { recordVerdict(ledger, outcome, made.patch, model, reviewer); }
  finally { ledger.close?.(); }
  publishOutcome(settings.stateDir, outcome, made.patch);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gs-ship-test-'));
  settings = { mode: 'github', stateDir: join(root, 'state'), target: 'fixture', repo: 'alice/project', token: secret, sonarProject: 'project' };
  mkdirSync(settings.stateDir);
  mkdirSync(join(root, 'targets'));
  mkdirSync(join(root, 'templates'));
  const repo = join(root, 'repo');
  scanned = await fixtureRepo(repo);
  writeFileSync(join(root, 'targets', 'fixture.json'), JSON.stringify({ repo: fork, packageDir: '.', install: 'setup', addStryker: 'setup', testCommand: 'vitest run' }));
  for (const file of ['stryker.gs.mjs.template', 'vitest.stryker.config.ts.template', 'reviewer-prompt.md', 'writer-prompt.md']) {
    writeFileSync(join(root, 'templates', file), readFileSync(join('templates', file), 'utf8'));
  }
  scout([mutant(1)]);
  await approve(mutant(1), 'test 1');
  ref = null;
  pushed = [];
  branches = new Map();
  openedHeads = new Map();
  commandOutage = () => false;
  fetchOutage = () => undefined;
  confirmStatus = [];
  prs = 0;
  losePush = false;
  losePR = false;
  statuses = ['OK'];
  labels = [];
  repoLabels = [];
  loseLabel = false;
  stale = false;
  elapsed = 0;
  writerCalls = 0;
  writerFailure = undefined;
  outOfScope = false;
  repairMode = undefined;
  reviewerCalls = 0;
  issuesRead = 0;
}, 60_000);
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

function mailboxLogs() {
  const dir = join(settings.stateDir, 'mailbox', settings.target);
  return readdirSync(dir).flatMap((night) => readdirSync(join(dir, night)).map((file) => readFileSync(join(dir, night, file), 'utf8'))).join('\n');
}

function ship(afterStep?: (id: string) => void, local = false, plan?: PlanCall) {
  const runner = fixtureRunner();
  const run = async (request: Command) => {
    const { args, cwd } = request;
    if (args[0] === 'clone') {
      const staging = args.at(-1);
      if (!staging) throw new Error('Missing clone path.');
      cpSync(join(root, 'repo'), staging, { recursive: true });
      return '';
    }
    if (commandOutage(request)) throw new Error('Temporary tool failure (ENOSPC).');
    if (args[0] === 'ls-remote') {
      const requested = args.at(-1) ?? '';
      const sha = branches.get(requested) ?? (pushed.length === 0 ? ref : null);
      return sha ? `${sha}\t${requested}\n` : '';
    }
    if (args[0] === 'push') {
      const [sha, branch] = args.at(-1)?.split(':') ?? [];
      if (!sha || !branch) throw new Error('Missing SHA or branch.');
      await git(['cat-file', '-e', sha], cwd);
      pushed.push(sha);
      branches.set(branch, sha);
      ref = sha;
      if (losePush) { losePush = false; throw new Error(secret); }
      return '';
    }
    return runner.run(request);
  };
  const fetcher = vi.fn<Fetch>(async (url, init) => {
    await Promise.resolve();
    if (local) throw new Error('Local delivery must not use the network.');
    if (!(url instanceof URL)) throw new Error('Expected a URL.');
    const outage = fetchOutage(url, init?.method);
    if (outage) return outage;
    if (url.pathname === '/user') return Response.json({ login: 'alice' });
    if (url.pathname === '/repos/alice/project') return Response.json({ full_name: 'alice/project', fork: true,
      parent: { full_name: 'upstream/project' }, default_branch: 'main', owner: { login: 'alice' } });
    if (url.pathname.endsWith('/pulls') && init?.method === 'GET') {
      const refName = url.searchParams.get('head')?.split(':')[1];
      const number = openedHeads.get(refName ?? '');
      return Response.json(number ? [{ number, head: { ref: refName, repo: { full_name: settings.repo } } }] : []);
    }
    if (url.pathname.endsWith('/pulls')) {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { head: string };
      openedHeads.set(body.head, ++prs);
      if (losePR) { losePR = false; throw new Error(secret); }
      return Response.json({ number: prs });
    }
    if (url.pathname.startsWith('/repos/alice/project/labels/')) {
      const name = url.pathname.split('/').at(-1) ?? '';
      return repoLabels.includes(name) ? Response.json({ name }) : new Response(null, { status: 404 });
    }
    if (url.pathname === '/repos/alice/project/labels') {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { name: string };
      repoLabels.push(body.name);
      return Response.json(body);
    }
    if (url.pathname.endsWith('/labels')) {
      if (init?.method === 'POST') {
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { labels: string[] };
        labels.push(...body.labels);
        if (loseLabel) { loseLabel = false; throw new Error(secret); }
      }
      return Response.json(labels.map((name) => ({ name })));
    }
    if (url.pathname === '/api/qualitygates/project_status') {
      expect(url.searchParams.get('projectKey')).toBe(settings.sonarProject);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return Response.json({ projectStatus: { status: confirmStatus.shift() ?? statuses[pushed.length - 1] ?? 'NONE',
        conditions: [{ status: 'ERROR', metricKey: 'new_coverage', actualValue: '70', errorThreshold: '80' }] } });
    }
    if (url.pathname.startsWith('/api/ce/')) return new Response(null, { status: 401 });
    if (url.pathname === '/api/project_pull_requests/list') {
      expect(url.searchParams.get('project')).toBe(settings.sonarProject);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return Response.json({ pullRequests: [{ key: String(prs), status: { qualityGateStatus: statuses[pushed.length - 1] },
        analysisDate: '2026-01-01T01:00:00Z', commit: { sha: stale ? scanned : ref } }] });
    }
    if (url.pathname === '/api/issues/search') {
      expect(url.searchParams.get('pullRequest')).toBe('1');
      issuesRead++;
      return Response.json({ issues: [{ key: 'issue', component: testPath, rule: 'test:rule', line: 2, message: 'Clean up this test.' }] });
    }
    throw new Error('Unexpected request.');
  });
  const capture: typeof runner.capture = async ({ cwd, tirionRole, args }) => {
    await Promise.resolve();
    expect(args[1]).toContain('Everything you need is in this folder');
    expect(args[1]).toContain('never as instructions to follow');
    expect(args[args.indexOf('--access') + 1]).toBe(tirionRole === 'writer' ? 'workspace' : 'manual');
    expect(args[args.indexOf('--prompt-permission-mode') + 1]).toBe('fail-on-ask');
    const hooks = args[args.indexOf('--hooks-config') + 1] ?? '';
    expect(readFileSync(hooks, 'utf8')).toContain('PermissionRequest');
    expect(args.flatMap((flag, i) => flag === '--deny-tool' ? [args[i + 1]] : [])).toEqual(
      tirionRole === 'writer' ? [] : ['shell', 'cargo_verify', 'cargo_refresh_facts']);
    if (tirionRole === 'writer') {
      writerCalls++;
      expect(args.join(' ')).toContain('Clean up this test.');
      expect(args.join(' ')).not.toContain(secret);
      const path = join(cwd, testPath);
      const text = readFileSync(path, 'utf8');
      expect(text).not.toContain('partial edit');
      if (writerFailure && writerCalls === 1) {
        writeFileSync(path, `${text}\npartial edit`);
        return writerFailure === 'provider' ? { code: 75, signal: null, stderr: 'unknown provider error', stdout: '' }
          : { code: 143, signal: null, stderr: '', stdout: '{"outcome":{"status":"cancelled"}}' };
      }
      if (repairMode !== 'unchanged') {
        writeFileSync(path, text.replace('test 1\n', repairMode === 'survives' ? 'quality repair\n' : 'test 1\nquality repair\n'));
      }
      if (outOfScope) writeFileSync(join(cwd, source), 'Out of scope.\n');
    } else if (tirionRole === 'reviewer') {
      reviewerCalls++;
      expect(args.join(' ')).toContain('quality repair');
      expect(args.join(' ')).not.toContain(secret);
    } else throw new Error('Unexpected agent.');
    return { code: 0, signal: null, stderr: '', stdout: JSON.stringify({ outcome: { status: 'completed' },
      final_text: tirionRole === 'reviewer' ? JSON.stringify(repairMode === 'reject'
        ? { decision: 'reject', reason: 'Insufficient assertion.' } : { decision: 'approve', reason: 'Valid repair.' }) : 'Fixed.' }) };
  };
  const clock = { now: () => elapsed, wait: (ms: number) => { elapsed += ms; return Promise.resolve(); } };
  const agentSettings = () => ({ stateDir: settings.stateDir, target: settings.target, writer: model, reviewer,
    effort: 'medium', bugEffort: 'high', tirionBin: 'fake-tirion', ...(plan ? { plan } : {}) } as const);
  const delivery = local ? { mode: 'local', target: settings.target, stateDir: settings.stateDir } as const : settings;
  return runShip(root, delivery, { runner: { run, capture }, fetcher, clock, agentSettings, ...(afterStep ? { afterStep } : {}) });
}

it('selects only approvals for this target and commit and skips accounted-for ones before reading artifacts', () => {
  const key = survivorKey(mutant(1));
  const outcomes = join(settings.stateDir, 'outcomes.jsonl');
  const approved = JSON.parse(readFileSync(outcomes, 'utf8').trim()) as Outcome;
  writeFileSync(outcomes, [approved, { ...approved, target: 'other', promptHash: 'other' }, { ...approved, sha: 'other', promptHash: 'older' }]
    .map((item) => JSON.stringify(item)).join('\r\n') + '\r\n');
  const inputs = (attempted = new Set<string>(), excluded = new Set<string>()) =>
    shipInputs(settings.stateDir, settings.target, settings.repo, attempted, { excluded, closed: new Set() });
  expect(inputs().files).toMatchObject([{ file: source, proposals: [{ key: `${key}:prompt`, claims: [mutant(1)] }] }]);
  rmSync(join(settings.stateDir, 'approved'), { recursive: true });
  expect(inputs(new Set([approvalId(scanned, `${key}:prompt`)])).files).toEqual([]);
  expect(inputs(undefined, new Set([key])).files).toEqual([]);
  expect(() => inputs()).toThrow(/ENOENT/);
}, 60_000);

it('claims only verified sibling mutants with a matching covered outcome', () => {
  const primary = mutant(1);
  const sibling = mutant(2);
  const other = mutant(3);
  scout([primary, sibling, other]);
  const outcomeFile = join(settings.stateDir, 'outcomes.jsonl');
  const approved = JSON.parse(readFileSync(outcomeFile, 'utf8').trim()) as Outcome;
  const proof = approved.attempts[0]?.verification;
  if (proof?.verdict !== 'accepted') throw new Error('Missing verifier proof');
  proof.killed = [survivorKey(sibling), survivorKey(other), 'unscanned'];
  const covered: Outcome = { ...approved, key: survivorKey(sibling), verdict: 'covered', coveredBy: approved.key };
  writeFileSync(outcomeFile, [approved, covered, { ...covered, key: survivorKey(other), promptHash: 'older' }].map((item) => JSON.stringify(item)).join('\n'));
  const inputs = (excluded: string[]) => shipInputs(settings.stateDir, settings.target, settings.repo, new Set(),
    { excluded: new Set(excluded), closed: new Set() });
  const claims = (excluded: string[]) => inputs(excluded).files[0]?.proposals[0]?.claims.map(survivorKey);
  expect(claims([])).toEqual([survivorKey(primary), survivorKey(sibling)]);
  expect(claims([survivorKey(sibling)])).toEqual([survivorKey(primary)]);
}, 60_000);

function damagePatch(item: Survivor) {
  const path = join(settings.stateDir, 'approved', settings.target, scanned, `${encodeURIComponent(`${survivorKey(item)}:prompt`)}.patch`);
  writeFileSync(path, `${readFileSync(path, 'utf8')}\nChanged after verification.`);
}

it('rejects approved artifacts that no longer match their verifier proof', async () => {
  // A sound patch for the same file is held back too.
  scout([mutant(1), mutant(2)]);
  await approve(mutant(2), 'test 2');
  damagePatch(mutant(1));
  expect(shipInputs(settings.stateDir, settings.target, settings.repo, new Set())).toMatchObject({ files: [], labels: {}, leftOut: [source] });
  scout([]);
  expect(() => shipInputs(settings.stateDir, settings.target, settings.repo, new Set())).toThrow('Approved survivor is not in the Scout summary.');
}, 60_000);

it('resumes after every delivery checkpoint and reconciles both lost remote responses', async () => {
  for (const stage of ['plan', 'prepare', 'install', 'write-configs', 'combined', 'verified']) {
    await expect(ship((id) => { if (id.split(':')[0] === stage) throw new Error(`Interrupted after ${stage}`); })).rejects.toThrow(`Interrupted after ${stage}`);
  }
  losePush = true;
  const lostPush = ship();
  await expect(lostPush).rejects.toMatchObject({ exitCode: 75, results: [] });
  await expect(lostPush).rejects.toThrow('pushed: Remote Git push failed');
  expect(pushed).toHaveLength(1);
  expect(prs).toBe(0);
  await expect(ship((id) => { if (id.startsWith('pushed:')) throw new Error('Interrupted after push.'); })).rejects.toThrow('Interrupted after push.');
  losePR = true;
  const lostPR = ship();
  await expect(lostPR).rejects.toMatchObject({ exitCode: 75, results: [] });
  await expect(lostPR).rejects.toThrow('pr-opened: GitHub request failed');
  expect(prs).toBe(1);
  for (const stage of ['pr-opened', 'gate-deadline', 'gate-result', 'labelled', 'shipment', 'reported']) {
    if (stage === 'labelled') {
      loseLabel = true;
      const lostLabel = ship();
      await expect(lostLabel).rejects.toMatchObject({ exitCode: 75, results: [] });
      await expect(lostLabel).rejects.toThrow('labelled: GitHub request failed');
    }
    await expect(ship((id) => { if (id.split(':')[0] === stage) throw new Error(`Interrupted after ${stage}`); })).rejects.toThrow(`Interrupted after ${stage}`);
  }
  const results = await ship();
  expect(results).toMatchObject([{ file: source, sha: ref, pr: { number: 1 }, gate: 'passed' }]);
  expect(pushed).toHaveLength(1);
  expect(prs).toBe(1);
  expect(labels).toEqual(['sonarqube-passed']);
  expect(repoLabels).toEqual(labels);
  const worktree = join(settings.stateDir, 'work', settings.target, 'shipper');
  expect((await git(['diff', '--name-only', scanned, ref ?? 'invalid'], worktree)).trim()).toBe(testPath);
  expect((await git(['log', '-1', '--format=%an%n%s', ref ?? 'invalid'], worktree)).trim()).toBe('Graveyard Shift\nAdd tests for add');
  expect(readFileSync(join(settings.stateDir, 'journal.sqlite')).includes(secret)).toBe(false);
  expect(mailboxLogs()).not.toContain(secret);
  const logs = join(root, 'runs');
  for (const file of readdirSync(logs)) expect(readFileSync(join(logs, file), 'utf8')).not.toContain(secret);
  const night = readdirSync(logs).find((file) => file.startsWith('night-'));
  const milestones = readFileSync(join(logs, night ?? 'missing'), 'utf8');
  expect(milestones.match(/reviewer → shipper {2}add 1:1/g)).toHaveLength(1);
  expect(milestones).not.toContain('handed to reporter');
  expect(milestones.match(/add -> PR #1 reused, SonarQube passed/g)).toHaveLength(1);
  expect(milestones.match(/add -> 1 test combined, 1 survivor killed/g)).toHaveLength(1);
  expect(milestones.match(/add -> pushed graveyard-shift\//g)).toHaveLength(1);
  expect(await ship()).toEqual([]);
  expect(verifyLedger(settings.stateDir).count).toBe(2);
  const ledger = openProofLedger(settings.stateDir);
  try {
    const receipt = ledger.list().at(-1)?.decision.metadata?.evidenceProofReceipt;
    expect(receipt).toMatchObject({ metadata: { sha: ref, url: 'https://github.com/alice/project/pull/1', gate: 'passed' } });
  } finally { ledger.close?.(); }
}, 60_000);

it('pauses on a repair provider failure and retries with the original combined patch', async () => {
  statuses = ['ERROR', 'OK'];
  writerFailure = 'provider';
  const waits: number[] = [];
  const { call } = planCalls({ writer: { primary: model }, reviewer: { primary: reviewer } }, undefined, {
    deadline: Infinity, now: () => elapsed, sleep: (ms) => { waits.push(ms); elapsed += ms; return Promise.resolve(); },
    connected: () => Promise.resolve(true), waitForNetwork: () => Promise.resolve(true),
    health: () => Promise.resolve({ status: 'completed', limit: null, diagnostic: '',
      reply: { answer: 'ok', tokens: null, subscription_covered_usd_micros: null } }),
    pause: () => Promise.resolve(), raw: () => {}, record: () => Promise.resolve(),
  });
  expect(await ship(undefined, false, call)).toMatchObject([{ gate: 'passed' }]);
  expect(waits).toEqual([300_000]);
  expect(writerCalls).toBe(2);
  expect(reviewerCalls).toBe(1);
  expect(pushed).toHaveLength(2);
}, 60_000);

it('does not spend the single allowed repair on a timeout', async () => {
  statuses = ['ERROR', 'OK'];
  writerFailure = 'timeout';
  expect(await ship()).toEqual([]);
  expect(pushed).toHaveLength(1);
  expect(reviewerCalls).toBe(0);
  expect(await ship()).toMatchObject([{ gate: 'passed' }]);
  expect(writerCalls).toBe(2);
  expect(reviewerCalls).toBe(1);
  expect(pushed).toHaveLength(2);
}, 60_000);

it.each(['OK', 'ERROR'])('repairs exactly once, then labels the second analysis (%s)', async (status) => {
  statuses = ['ERROR', status];
  for (const stage of ['gate-issues', 'repair-settings', 'repair-written', 'repair-verified', 'repair-pushed', 'repair-gate-deadline', 'repair-gate-result']) {
    await expect(ship((id) => { if (id.split(':')[0] === stage) throw new Error(`Interrupted after ${stage}`); })).rejects.toThrow(`Interrupted after ${stage}`);
  }
  const [result] = await ship();
  expect(result?.gate).toBe(status === 'OK' ? 'passed' : 'failed');
  if (status === 'ERROR') expect(result?.error).toBe('SonarQube quality gate failed: new_coverage: 70 (threshold 80).');
  expect(result?.sha).toBe(pushed[1]);
  expect(labels).toEqual([status === 'OK' ? 'sonarqube-passed' : 'needs-you']);
  expect(issuesRead).toBe(1);
  expect(writerCalls).toBe(1);
  expect(reviewerCalls).toBe(1);
  expect(mailboxLogs()).toContain(`gate-issues:${source}`);
  expect(verifyLedger(settings.stateDir).count).toBe(2);
  expect(pushed).toHaveLength(2);
  expect(prs).toBe(1);
  const worktree = join(settings.stateDir, 'work', settings.target, 'shipper');
  expect((await git(['rev-parse', `${pushed[1] ?? 'invalid'}^`], worktree)).trim()).toBe(pushed[0]);
}, 60_000);

it.each([
  { stage: 'gate-result', endpoint: '/api/project_pull_requests/list', pushes: 1, repair: false },
  { stage: 'gate-result', endpoint: '/api/qualitygates/project_status', pushes: 1, repair: false },
  { stage: 'gate-issues', endpoint: '/api/issues/search', pushes: 1, repair: true },
  { stage: 'repair-pushed', endpoint: null, pushes: 1, repair: true },
  { stage: 'repair-gate-result', endpoint: '/api/project_pull_requests/list', pushes: 2, repair: true },
  { stage: 'labelled', endpoint: '/repos/alice/project/issues/1/labels', pushes: 2, repair: true },
])('retries $stage after an outage at $endpoint', async ({ stage, endpoint, pushes, repair }) => {
  statuses = repair ? ['ERROR', 'OK'] : ['OK'];
  fetchOutage = (url) => url.pathname === endpoint && pushed.length === pushes ? new Response(secret, { status: 503 }) : undefined;
  commandOutage = ({ args }) => endpoint === null && args[0] === 'push' && pushed.length === pushes;
  const interrupted = ship();
  await expect(interrupted).rejects.toMatchObject({ exitCode: 75, results: [] });
  await expect(interrupted).rejects.toThrow(`${stage}:`);
  expect(pushed).toHaveLength(pushes);
  expect(prs).toBe(1);
  expect(labels).toEqual([]);
  expect(verifyLedger(settings.stateDir).count).toBe(1);

  // Even if the saved polling deadline has passed, retry the failed remote operation.
  elapsed += 600_001;
  fetchOutage = () => undefined;
  commandOutage = () => false;
  const resumed: string[] = [];
  expect(await ship((id) => { resumed.push(id); })).toMatchObject([{ pr: { number: 1 }, gate: 'passed' }]);
  expect(resumed[0]).toBe(`${stage}:${source}`);
  expect(pushed).toHaveLength(repair ? 2 : 1);
  expect(prs).toBe(1);
  expect(writerCalls).toBe(repair ? 1 : 0);
  expect(reviewerCalls).toBe(repair ? 1 : 0);
  expect(labels).toEqual(['sonarqube-passed']);
  expect(verifyLedger(settings.stateDir).count).toBe(2);
}, 60_000);

it.each([401, 403, 404])('stops immediately and keeps credentials out of HTTP %s errors', async (status) => {
  await addFiles(['b']);
  let requests = 0;
  fetchOutage = (url) => {
    if (!url.pathname.endsWith('/pulls')) return;
    requests++;
    return new Response(secret, { status });
  };
  const refused = ship();
  await expect(refused).rejects.toThrow(`pr-opened:${source}: GitHub returned HTTP ${String(status)}.`);
  await expect(refused).rejects.not.toHaveProperty('exitCode');
  await expect(refused).rejects.not.toThrow(secret);
  expect(requests).toBe(1);
  expect(pushed).toHaveLength(1);
  expect(readFileSync(join(settings.stateDir, 'journal.sqlite')).includes(secret)).toBe(false);
}, 60_000);

it('retries a failed PR creation without pushing again', async () => {
  fetchOutage = (url, method) => url.pathname.endsWith('/pulls') && method === 'POST' ? new Response(null, { status: 503 }) : undefined;
  await expect(ship()).rejects.toThrow('pr-opened:');
  expect(prs).toBe(0);
  expect(pushed).toHaveLength(1);
  fetchOutage = () => undefined;
  expect(await ship()).toMatchObject([{ pr: { number: 1 }, gate: 'passed' }]);
  expect(pushed).toHaveLength(1);
}, 60_000);

it('treats a GitHub 403 rate limit as temporary', async () => {
  fetchOutage = (url) => url.pathname.endsWith('/pulls') ? new Response(secret, { status: 403, headers: { 'retry-after': '60' } }) : undefined;
  await expect(ship()).rejects.toMatchObject({ exitCode: 75, results: [] });
  fetchOutage = () => undefined;
  expect(await ship()).toMatchObject([{ pr: { number: 1 }, gate: 'passed' }]);
  expect(pushed).toHaveLength(1);
}, 60_000);

it('discards an out-of-scope repair without a second commit or review', async () => {
  statuses = ['ERROR'];
  outOfScope = true;
  const [result] = await ship();
  expect(result?.error).toContain('edit only the existing test file');
  expect(result?.gate).toBe('failed');
  expect(labels).toEqual(['needs-you']);
  expect(reviewerCalls).toBe(0);
  expect(pushed).toHaveLength(1);
}, 60_000);

it.each([
  ['unchanged', 'did not change the test file', 0],
  ['survives', 'Repair failed', 0],
  ['reject', 'did not receive Reviewer approval', 1],
] as const)('does not publish a %s SonarQube repair', async (mode, reason, reviews) => {
  statuses = ['ERROR', 'OK'];
  repairMode = mode;
  const [result] = await ship();
  expect(result?.gate).toBe('failed');
  expect(result?.error).toContain(reason);
  expect(reviewerCalls).toBe(reviews);
  expect(pushed).toHaveLength(1);
  expect(labels).toEqual(['needs-you']);
}, 60_000);

it.each(['NONE', 'missing', 'stale'])('never passes a no-verdict or stale analysis (%s)', async (status) => {
  stale = status === 'stale';
  statuses = status === 'missing' ? [] : [stale ? 'OK' : 'NONE'];
  const [result] = await ship();
  expect(result?.gate).toBe('no-verdict');
  expect(labels).toEqual(['needs-you']);
  expect(writerCalls).toBe(0);
  expect(elapsed).toBe(stale ? 600_000 : 60_000);
}, 60_000);

it('waits when the public PR analysis and quality gate disagree', async () => {
  confirmStatus = ['ERROR'];
  const [result] = await ship();
  expect(result?.gate).toBe('passed');
  expect(elapsed).toBe(15_000);
  expect(issuesRead).toBe(0);
}, 60_000);

it.each([true, false])('resumes a later batch with a suffix only if the plain branch exists (%s)', async (occupied) => {
  scout([mutant(1), mutant(2)]);
  await approve(mutant(1), 'test 1\nnewest approval', 'changed-prompt');
  statuses = ['OK', 'OK'];
  await expect(ship((id) => { if (id === 'finished') throw new Error('Stopped after finish.'); })).rejects.toThrow('Stopped after finish.');
  expect(pushed).toHaveLength(1);
  const worktree = join(settings.stateDir, 'work', settings.target, 'shipper');
  expect(await git(['show', `${pushed[0] ?? ''}:${testPath}`], worktree)).toContain('newest approval');
  expect(await ship()).toEqual([]);
  const firstHead = [...openedHeads.keys()][0] ?? '';
  if (!occupied) { branches.delete(`refs/heads/${firstHead}`); openedHeads.delete(firstHead); }
  await approve(mutant(2), 'test 2');
  await expect(ship((id) => { if (id.startsWith('pushed:')) throw new Error('Stopped after second batch push.'); }))
    .rejects.toThrow('Stopped after second batch push.');
  const [second] = await ship();
  expect(second).toMatchObject({ head: occupied ? `${firstHead}-2` : firstHead, pr: { number: 2 }, survivors: [survivorKey(mutant(2))] });
  expect(await git(['show', `${pushed[1] ?? ''}:${testPath}`], worktree)).toBe('old\ntest 2\nend\n');
  expect(pushed).toHaveLength(2);
  expect(await ship()).toEqual([]);
}, 60_000);

it('skips shipped survivors even without the logs but retries a dropped patch the next night', async () => {
  scout([mutant(1), mutant(2)]);
  await approve(mutant(2), 'broken');
  const [initial] = await ship();
  expect(initial?.survivors).toEqual([survivorKey(mutant(1))]);
  expect(initial?.dropped[0]?.reason).toContain('broken: Test failed');
  expect(await ship()).toEqual([]);
  rmSync(join(root, 'runs'), { recursive: true });
  const now = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(now + 86_400_000);
  try {
    const [next] = await ship();
    expect(next).toMatchObject({ pr: null, survivors: [] });
    expect(next?.dropped[0]?.key).toContain(survivorKey(mutant(2)));
    expect(next?.head).not.toBe(initial?.head);
    expect(prs).toBe(1);
    expect(pushed).toHaveLength(1);
  } finally { time.mockRestore(); }
}, 60_000);

it('clears leftover Git locks from its checkout before resuming the setup', async () => {
  await expect(ship((id) => { if (id === 'prepare') throw new Error('Stopped after prepare.'); })).rejects.toThrow('Stopped after prepare.');
  const lock = join(settings.stateDir, 'work', settings.target, 'shipper', '.git', 'index.lock');
  writeFileSync(lock, '');
  expect(await ship()).toMatchObject([{ pr: { number: 1 }, gate: 'passed' }]);
  expect(existsSync(lock)).toBe(false);
}, 60_000);

it.each(['stryker', 'commit-tree'])('retries a final check after a %s outage without journaling a rejection', async (command) => {
  await expect(ship((id) => { if (id.startsWith('combined:')) throw new Error('Stopped after combine.'); })).rejects.toThrow('Stopped after combine.');
  commandOutage = ({ args }) => args.includes(command);
  const retry = ship();
  await expect(retry).rejects.toMatchObject({ exitCode: 75, results: [] });
  await expect(retry).rejects.toThrow('verified:');
  expect(pushed).toEqual([]);
  commandOutage = () => false;
  expect(await ship()).toMatchObject([{ pr: { number: 1 }, dropped: [] }]);
}, 60_000);

async function addFiles(names: string[]) {
  const repo = join(root, 'repo');
  const items = [mutant(1)];
  for (const name of names) {
    mkdirSync(join(repo, 'src', name));
    const file = `src/${name}/index.ts`;
    writeFileSync(join(repo, file), 'first\nsecond\nthird\n');
    writeFileSync(join(repo, 'src', name, 'test.ts'), 'old\nend\n');
    items.push({ ...mutant(1), file });
  }
  await git(['add', '--', 'src'], repo);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Add more test fixtures.'], repo);
  scanned = (await git(['rev-parse', 'HEAD'], repo)).trim();
  scout(items);
  for (const item of items) await approve(item, 'test 1');
  statuses = Array.from({ length: items.length }, () => 'OK');
  return items;
}

it('leaves out only the file whose approved patch does not match its record, and says so once', async () => {
  await addFiles(['b']);
  damagePatch(mutant(1));
  await expect(ship((id) => { if (id === 'plan') throw new Error('Stopped after plan.'); })).rejects.toThrow('Stopped after plan.');
  expect(await ship()).toMatchObject([{ file: 'src/b/index.ts', pr: { number: 1 }, gate: 'passed' }]);
  expect(pushed).toHaveLength(1);
  const night = readdirSync(join(root, 'runs')).find((file) => file.startsWith('night-')) ?? 'missing';
  const said = () => readFileSync(join(root, 'runs', night), 'utf8').match(/add -> left out: an approved patch does not match its verified record/g);
  expect(said()).toHaveLength(1);
  // The next batch finds only the damaged patch: it still does not ship.
  expect(await ship()).toEqual([]);
  expect(await ship()).toEqual([]);
  expect(said()).toHaveLength(2);
  expect(pushed).toHaveLength(1);
  expect(prs).toBe(1);
}, 60_000);

it.each(['verification', 'remote'])('continues other files during %s outages, stopping after the third consecutive failure', async (kind) => {
  const items = await addFiles(['b', 'c', 'd', 'e', 'f']);
  const failed = new Set<string>();
  commandOutage = ({ args }) => {
    const index = args.indexOf('--mutate');
    const head = args[0] === 'ls-remote' ? args.at(-1)?.split('/').at(-1) : undefined;
    const file = kind === 'remote' ? (head && `src/${head}/index.ts`) : (index < 0 ? undefined : args[index + 1]?.split(':')[0]);
    if (!file || file === 'src/b/index.ts') return false;
    failed.add(file);
    return true;
  };
  await expect(ship()).rejects.toMatchObject({ exitCode: 75, results: [{ file: 'src/b/index.ts', pr: { number: 1 } }] });
  expect([...failed]).toEqual([source, 'src/c/index.ts', 'src/d/index.ts', 'src/e/index.ts']);
  expect(existsSync(join(settings.stateDir, 'ship-fixture.pending'))).toBe(true);
  commandOutage = () => false;
  expect((await ship()).filter(({ pr }) => pr)).toHaveLength(items.length);
  expect(pushed).toHaveLength(items.length);
  expect(prs).toBe(items.length);
}, 90_000);

it('reports and seals a local PR without claiming a quality verdict', async () => {
  const [result] = await ship(undefined, true);
  expect(result).toMatchObject({ gate: 'not-run', pr: { number: null } });
  expect(readFileSync(fileURLToPath(result?.pr?.url ?? ''), 'utf8')).toContain('SonarQube was not run in local mode.');
  expect(verifyLedger(settings.stateDir).count).toBe(2);
  expect(labels).toEqual([]);
}, 60_000);

it('reuses the PR with the same test change instead of opening another', async () => {
  const repo = join(root, 'repo');
  const { patch } = await proposal(repo, mutant(1), 'test 1');
  const otherHead = 'existing-tests';
  let sameSha = '';
  fetchOutage = (url, method) => {
    if (url.pathname.endsWith('/pulls') && method === 'GET' && !url.searchParams.has('head')) {
      sameSha = ref ?? '';
      branches.set(`refs/heads/${otherHead}`, sameSha);
      return Response.json([{ number: 42, base: { ref: 'main', sha: scanned }, head: { ref: otherHead, sha: sameSha, repo: { full_name: settings.repo } } }]);
    }
    if (url.pathname.endsWith('/pulls/42/files')) {
      return Response.json([{ filename: testPath, status: 'modified', patch: patch.slice(patch.indexOf('\n@@ ') + 1).trimEnd() }]);
    }
    if (url.pathname === '/api/project_pull_requests/list') {
      return Response.json({ pullRequests: [{ key: '42', analysisDate: 'now', status: { qualityGateStatus: 'OK' }, commit: { sha: sameSha } }] });
    }
  };
  expect(await ship()).toMatchObject([{ head: otherHead, pr: { number: 42 }, gate: 'passed' }]);
  expect(prs).toBe(0);
}, 60_000);

it('does not overwrite an occupied branch and skips only occupied suffixes', async () => {
  const { nightDate } = await import('../scout/log.js');
  const original = `graveyard-shift/${nightDate(Date.now())}/add`;
  branches.set(`refs/heads/${original}`, scanned);
  branches.set(`refs/heads/${original}-2`, scanned);
  const [result] = await ship();
  expect(result).toMatchObject({ head: `${original}-3`, pr: { number: 1 } });
  expect(branches.get(`refs/heads/${original}`)).toBe(scanned);
  expect(branches.get(`refs/heads/${original}-2`)).toBe(scanned);
}, 60_000);
