import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publishOutcome, type Outcome } from '../hunt/results.js';
import { openProofLedger, recordVerdict, verifyLedger } from '../ledger.js';
import type { Command } from '../scout/runner.js';
import { fixtureRepo, fixtureRunner, git, mutant, proposal, source, testPath } from './fixture.test-support.js';
import { runShip } from './index.js';
import type { Fetch } from './remote.js';
import type { GithubSettings } from './settings.js';

let root: string;
let settings: GithubSettings;
let scanned: string;
let ref: string | null;
let pushed: string[];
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
let outOfScope: boolean;
let reviewerCalls: number;
let issuesRead: number;
const secret = 'shipping-secret-for-tests';
const model = { profile: 'fixture', model: 'writer' };
const reviewer = { profile: 'fixture', model: 'reviewer' };
const fork = 'https://github.com/alice/project.git';
const review = { decision: 'approve', reason: 'Valid regression.', model: reviewer.model, promptHash: 'review', calls: [] } as const;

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
  const made = await proposal(repo, mutant(1), 'test 1');
  writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha: scanned, survivors: [{ ...mutant(1), key: made.key }] }));
  const outcome: Outcome = { key: made.key, sha: scanned, target: settings.target, promptHash: 'prompt', verdict: 'approved',
    review: { ...review, calls: [] }, attempts: [{ number: 1, writer: { answer: null, tokens: null, subscription_covered_usd_micros: null },
      writerModel: model.model, review: { ...review, calls: [] }, verification: { verdict: 'accepted', failedCheck: null, evidence: 'Killed.' },
      patchSha256: createHash('sha256').update(made.patch).digest('hex') }] };
  const ledger = openProofLedger(settings.stateDir);
  try { recordVerdict(ledger, outcome, made.patch, model, reviewer); }
  finally { ledger.close?.(); }
  publishOutcome(settings.stateDir, outcome, made.patch);
  ref = null;
  pushed = [];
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
  outOfScope = false;
  reviewerCalls = 0;
  issuesRead = 0;
}, 60_000);
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

function mailboxLogs() {
  const dir = join(settings.stateDir, 'mailbox', settings.target);
  return readdirSync(dir).flatMap((night) => readdirSync(join(dir, night)).map((file) => readFileSync(join(dir, night, file), 'utf8'))).join('\n');
}

function ship(afterStep?: (id: string) => void, local = false) {
  const runner = fixtureRunner();
  const run = async (request: Command) => {
    const { args, cwd } = request;
    if (args[0] === 'clone') {
      const staging = args.at(-1);
      if (!staging) throw new Error('Missing clone path.');
      cpSync(join(root, 'repo'), staging, { recursive: true });
      return '';
    }
    if (args[0] === 'ls-remote') return ref ? `${ref}\t${args.at(-1) ?? ''}\n` : '';
    if (args[0] === 'push') {
      const sha = args.at(-1)?.split(':')[0];
      if (!sha) throw new Error('Missing SHA.');
      await git(['cat-file', '-e', sha], cwd);
      pushed.push(sha);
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
    if (url.pathname === '/user') return Response.json({ login: 'alice' });
    if (url.pathname === '/repos/alice/project') return Response.json({ full_name: 'alice/project', fork: true,
      parent: { full_name: 'upstream/project' }, default_branch: 'main', owner: { login: 'alice' } });
    if (url.pathname.endsWith('/pulls') && init?.method === 'GET') {
      const refName = url.searchParams.get('head')?.split(':')[1];
      return Response.json(prs ? [{ number: 1, head: { ref: refName, repo: { full_name: settings.repo } } }] : []);
    }
    if (url.pathname.endsWith('/pulls')) {
      prs++;
      if (losePR) { losePR = false; throw new Error(secret); }
      return Response.json({ number: 1 });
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
    if (url.pathname === '/api/qualitygates/project_status') return Response.json({ projectStatus: { status: statuses[pushed.length - 1] ?? 'NONE' } });
    if (url.pathname === '/api/ce/component') return Response.json({ current: { id: 'task', status: 'SUCCESS' } });
    if (url.pathname === '/api/ce/task') return Response.json({ task: { id: 'task', status: 'SUCCESS', analysisId: 'analysis',
      componentKey: settings.sonarProject, pullRequest: '1', scannerContext: `sonar.scm.revision=${stale ? scanned : ref ?? ''}` } });
    if (url.pathname === '/api/issues/search') {
      expect(url.searchParams.get('pullRequest')).toBe('1');
      issuesRead++;
      return Response.json({ issues: [{ key: 'issue', component: testPath, rule: 'test:rule', line: 2, message: 'Clean up this test.' }] });
    }
    throw new Error('Unexpected request.');
  });
  const capture: typeof runner.capture = async ({ cwd, tirionRole, args }) => {
    await Promise.resolve();
    if (tirionRole === 'writer') {
      writerCalls++;
      expect(args.join(' ')).toContain('Clean up this test.');
      expect(args.join(' ')).not.toContain(secret);
      const path = join(cwd, testPath);
      writeFileSync(path, readFileSync(path, 'utf8').replace('test 1\n', 'test 1\nquality repair\n'));
      if (outOfScope) writeFileSync(join(cwd, source), 'Out of scope.\n');
    } else if (tirionRole === 'reviewer') {
      reviewerCalls++;
      expect(args.join(' ')).toContain('quality repair');
      expect(args.join(' ')).not.toContain(secret);
    } else throw new Error('Unexpected agent.');
    return { code: 0, signal: null, stderr: '', stdout: JSON.stringify({ outcome: { status: 'completed' },
      final_text: tirionRole === 'reviewer' ? '{"decision":"approve","reason":"Valid repair."}' : 'Fixed.' }) };
  };
  const clock = { now: () => elapsed, wait: (ms: number) => { elapsed += ms; return Promise.resolve(); } };
  const agentSettings = () => ({ stateDir: settings.stateDir, target: settings.target, writer: model, reviewer,
    effort: 'medium', bugEffort: 'high', tirionBin: 'fake-tirion' } as const);
  const delivery = local ? { mode: 'local', target: settings.target, stateDir: settings.stateDir } as const : settings;
  return runShip(root, delivery, { runner: { run, capture }, fetcher, clock, agentSettings, ...(afterStep ? { afterStep } : {}) });
}

it('resumes after every delivery checkpoint and reconciles both lost remote responses', async () => {
  for (const stage of ['plan', 'prepare', 'install', 'write-configs', 'combined', 'verified']) {
    await expect(ship((id) => { if (id.split(':')[0] === stage) throw new Error(`Interrupted after ${stage}`); })).rejects.toThrow(`Interrupted after ${stage}`);
  }
  losePush = true;
  await expect(ship()).rejects.toThrow(/^pushed:.*Remote Git push failed/);
  expect(pushed).toHaveLength(1);
  expect(prs).toBe(0);
  await expect(ship((id) => { if (id.startsWith('pushed:')) throw new Error('Interrupted after push.'); })).rejects.toThrow('Interrupted after push.');
  losePR = true;
  await expect(ship()).rejects.toThrow(/^pr-opened:.*GitHub request failed/);
  expect(prs).toBe(1);
  for (const stage of ['pr-opened', 'gate-deadline', 'gate-result', 'labelled', 'shipment', 'reported', 'finished']) {
    if (stage === 'labelled') {
      loseLabel = true;
      await expect(ship()).rejects.toThrow(/^labelled:.*GitHub request failed/);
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
  expect((await git(['log', '-1', '--format=%s', ref ?? 'invalid'], worktree)).trim()).toBe(`Add regression tests for ${source}.`);
  expect(readFileSync(join(settings.stateDir, 'journal.sqlite')).includes(secret)).toBe(false);
  expect(mailboxLogs()).not.toContain(secret);
  const logs = join(root, 'runs');
  for (const file of readdirSync(logs)) expect(readFileSync(join(logs, file), 'utf8')).not.toContain(secret);
  const night = readdirSync(logs).find((file) => file.startsWith('night-'));
  const milestones = readFileSync(join(logs, night ?? 'missing'), 'utf8');
  expect(milestones.match(/handed to shipper/g)).toHaveLength(1);
  expect(milestones.match(/handed to reporter/g)).toHaveLength(1);
  expect(milestones.match(/PR #1 opened, SonarQube passed/g)).toHaveLength(1);
  expect(verifyLedger(settings.stateDir).count).toBe(2);
  const ledger = openProofLedger(settings.stateDir);
  try {
    const receipt = ledger.list().at(-1)?.decision.metadata?.evidenceProofReceipt;
    expect(receipt).toMatchObject({ metadata: { sha: ref, url: 'https://github.com/alice/project/pull/1', gate: 'passed' } });
  } finally { ledger.close?.(); }
}, 60_000);

it.each(['OK', 'ERROR'])('repairs exactly once, then labels the second analysis (%s)', async (status) => {
  statuses = ['ERROR', status];
  for (const stage of ['gate-issues', 'repair-settings', 'repair-written', 'repair-verified', 'repair-pushed', 'repair-gate-deadline', 'repair-gate-result']) {
    await expect(ship((id) => { if (id.split(':')[0] === stage) throw new Error(`Interrupted after ${stage}`); })).rejects.toThrow(`Interrupted after ${stage}`);
  }
  const [result] = await ship();
  expect(result?.gate).toBe(status === 'OK' ? 'passed' : 'failed');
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

it.each(['NONE', 'stale'])('never passes a no-verdict or stale analysis (%s)', async (status) => {
  stale = status === 'stale';
  statuses = [stale ? 'OK' : 'NONE'];
  const [result] = await ship();
  expect(result?.gate).toBe('no-verdict');
  expect(labels).toEqual(['needs-you']);
  expect(writerCalls).toBe(0);
  expect(elapsed).toBe(stale ? 600_000 : 0);
}, 60_000);

it('reports and seals a local PR without claiming a quality verdict', async () => {
  const [result] = await ship(undefined, true);
  expect(result).toMatchObject({ gate: 'not-run', pr: { number: null } });
  expect(readFileSync(fileURLToPath(result?.pr?.url ?? ''), 'utf8')).toContain('SonarQube was not run in local mode.');
  expect(verifyLedger(settings.stateDir).count).toBe(2);
  expect(labels).toEqual([]);
}, 60_000);

it('stops a file rather than overwriting another commit on its branch', async () => {
  ref = scanned;
  const [result] = await ship();
  expect(result?.error).toContain('Conflicting branch');
  expect(result?.pr).toBeNull();
  expect(pushed).toEqual([]);
  expect(prs).toBe(0);
}, 60_000);
