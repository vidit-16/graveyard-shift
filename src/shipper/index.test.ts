import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publishOutcome, type Outcome } from '../hunt/results.js';
import { openProofLedger, recordVerdict } from '../ledger.js';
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
}, 60_000);
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

function ship(afterStep?: (id: string) => void) {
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
    if (!(url instanceof URL)) throw new Error('Expected a URL.');
    if (url.pathname === '/user') return Response.json({ login: 'alice' });
    if (url.pathname === '/repos/alice/project') return Response.json({ full_name: 'alice/project', fork: true,
      parent: { full_name: 'upstream/project' }, default_branch: 'main', owner: { login: 'alice' } });
    if (url.pathname.endsWith('/pulls') && init?.method === 'GET') return Response.json(prs ? [{ number: 1 }] : []);
    if (url.pathname.endsWith('/pulls')) {
      prs++;
      if (losePR) { losePR = false; throw new Error(secret); }
      return Response.json({ number: 1 });
    }
    throw new Error('Unexpected request.');
  });
  return runShip(root, settings, { runner: { ...runner, run }, fetcher, ...(afterStep ? { afterStep } : {}) });
}

it('resumes after every delivery checkpoint and reconciles both lost remote responses', async () => {
  for (const stage of ['plan', 'combined', 'verified']) {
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
  for (const stage of ['pr-opened', 'gate-result', 'labelled', 'finished']) {
    await expect(ship((id) => { if (id.split(':')[0] === stage) throw new Error(`Interrupted after ${stage}`); })).rejects.toThrow(`Interrupted after ${stage}`);
  }
  const results = await ship();
  expect(results).toMatchObject([{ file: source, sha: ref, pr: { number: 1 }, gate: 'pending' }]);
  expect(pushed).toHaveLength(1);
  expect(prs).toBe(1);
  const worktree = join(settings.stateDir, 'work', settings.target, 'shipper');
  expect((await git(['diff', '--name-only', scanned, ref ?? 'invalid'], worktree)).trim()).toBe(testPath);
  expect((await git(['log', '-1', '--format=%s', ref ?? 'invalid'], worktree)).trim()).toBe(`Add regression tests for ${source}.`);
  expect(readFileSync(join(settings.stateDir, 'journal.sqlite')).includes(secret)).toBe(false);
}, 60_000);

it('stops a file rather than overwriting another commit on its branch', async () => {
  ref = scanned;
  const [result] = await ship();
  expect(result?.error).toContain('Conflicting branch');
  expect(result?.pr).toBeNull();
  expect(pushed).toEqual([]);
  expect(prs).toBe(0);
}, 60_000);
