import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { journalRecords, openScoutJournal } from '../journal.js';
import type { HuntOptions } from '../hunt/index.js';
import type { ModelSettings } from '../config.js';
import { summarizeSurvivors } from '../scout/survivors.js';
import { fixtureRunner, git, mutant } from '../shipper/fixture.test-support.js';
import type { ShipOptions } from '../shipper/index.js';
import type { Job, Phase } from './index.js';
import { chatgptSignOut } from './login.test-support.js';
import { pauseHistory } from './limits.js';
import { parseNightSettings, type NightSettings } from './settings.js';

const boundary = vi.hoisted(() => ({ settings: vi.fn(), scout: vi.fn(), candidates: vi.fn(), hunt: vi.fn(), ship: vi.fn(), analyst: vi.fn(), report: vi.fn() }));
vi.mock('./settings.js', async (load) => ({ ...await load<typeof import('./settings.js')>(), loadNightSettings: boundary.settings }));
vi.mock('../scout/index.js', () => ({ runScout: boundary.scout }));
vi.mock('../scout/runner.js', async (load) => ({ ...await load<typeof import('../scout/runner.js')>(), createRunner: () => fixtureRunner() }));
vi.mock('../hunt/index.js', () => ({ runHunt: boundary.hunt, loadCandidates: boundary.candidates }));
vi.mock('../shipper/index.js', () => ({ runShip: boundary.ship }));
vi.mock('../analyst/index.js', () => ({ runAnalyst: boundary.analyst }));
vi.mock('../reporter/index.js', () => ({ runReporter: boundary.report }));
vi.mock('./coverage.js', () => ({ priorCoverage: () => Promise.resolve({ excluded: new Set(), closed: new Set() }) }));
vi.mock('../scout/log.js', async (load) => {
  const actual = await load<typeof import('../scout/log.js')>();
  return { ...actual, createNightLog: (_cwd: string, date?: string, name?: string) => {
    const settings = boundary.settings() as NightSettings;
    return actual.createNightLog(settings.stateDir, date, name);
  } };
});

let dir: string;
let settings: NightSettings;
let shift: Job['shift'];

beforeEach(() => {
  for (const mock of Object.values(boundary)) mock.mockReset();
  dir = mkdtempSync(join(tmpdir(), 'gs-worker-'));
  mkdirSync(join(dir, 'targets'));
  writeFileSync(join(dir, 'targets', 'fixture.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
  settings = parseNightSettings({ GS_TARGET: 'fixture', GS_STATE_DIR: dir, GS_WRITER_PROFILE: 'writer', GS_WRITER_MODEL: 'w',
    GS_REVIEWER_PROFILE: 'chatgpt', GS_REVIEWER_MODEL: 'r', GS_SONAR_PROJECT: 'fixture' }, dir);
  boundary.settings.mockReturnValue(settings);
  boundary.candidates.mockReturnValue({ survivors: [] });
  boundary.analyst.mockResolvedValue({ note: 'ranked' });
  shift = { start: Date.now(), deadline: Date.now() + 60 * 60_000, date: '2026-07-11', roundSize: 4, max: null, rehearsal: true };
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

const rows = () => journalRecords(dir, 'night-phase:fixture', shift.date);
const logs = () => readdirSync(join(dir, 'runs')).map((name) => readFileSync(join(dir, 'runs', name), 'utf8')).join('\n');

const getExitCode = () => process.exitCode;

async function worker(phase: Phase, id: string = phase, earlierCopies?: string[]) {
  const argv = process.argv;
  const exit = process.exitCode;
  try {
    process.argv = [process.execPath, 'worker.js', JSON.stringify({ phase, id, limit: 4, shift, earlierCopies }), String(process.pid)];
    process.exitCode = undefined;
    vi.resetModules();
    await import('./worker.js');
    return getExitCode();
  } finally {
    process.argv = argv;
    process.exitCode = exit;
  }
}

it('journals each phase once and runs no Hunt or Analyst without a completed scan', async () => {
  const scout = await openScoutJournal(dir, 'night-phase:fixture', shift.date);
  try {
    await worker('hunt', 'hunt:empty');
    await worker('analyst', 'analyst:empty');
    await worker('scout', 'scout:empty');
    expect(boundary.hunt).not.toHaveBeenCalled();
    expect(boundary.analyst).not.toHaveBeenCalled();
    boundary.candidates.mockReturnValue({ sha: 'scanned', survivors: [] });
    await worker('scout');
    await worker('analyst');
    await worker('analyst');
    await worker('reporter');
    expect(boundary.analyst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sha: 'scanned', rehearsal: true, project: 'fixture' }));
    expect(boundary.report).toHaveBeenCalledOnce();
    expect(await scout.completedResult('scout:empty')).toEqual({});
    expect(await scout.completedResult('scout')).toEqual({ sha: 'scanned', batchIds: [] });
    expect(await scout.completedResult('analyst')).toEqual({ note: 'ranked' });
  } finally { scout.close(); }
}, 30_000);

const scan = (scanned: number, failed: number) => ({ sha: 'scanned', survivors: [],
  batchIds: Array.from({ length: scanned }, (_, i) => `batch:${String(i)}`),
  failedBatches: Array.from({ length: failed }, (_, i) => ({ id: `failed:${String(i)}`, files: [], error: 'No tests were executed' })) });

it('scans a batch that fails twice and then works', async () => {
  boundary.candidates.mockReturnValueOnce(scan(1, 1)).mockReturnValueOnce(scan(1, 1)).mockReturnValue(scan(2, 0));
  expect(await worker('scout')).toBeUndefined();
  expect(boundary.scout).toHaveBeenCalledTimes(3);
  expect((await rows()).find(({ stepId }) => stepId === 'scout')?.result).toEqual({ sha: 'scanned', batchIds: ['batch:0', 'batch:1'] });
  expect(readdirSync(dir)).not.toContain('runs');
});

it('fails the phase when every batch still fails after three calls', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  boundary.candidates.mockReturnValue(scan(0, 2));
  expect(await worker('scout')).toBe(1);
  expect(boundary.scout).toHaveBeenCalledTimes(3);
  expect(error).toHaveBeenCalledWith('None of the 2 Scout batches could be scanned: No tests were executed');
  expect((await rows()).some(({ stepId, status }) => stepId === 'scout' && status === 'succeeded')).toBe(false);
});

it('logs one line for the batches that still fail, and hunts the rest', async () => {
  boundary.candidates.mockReturnValue(scan(12, 2));
  expect(await worker('scout')).toBeUndefined();
  expect(boundary.scout).toHaveBeenCalledTimes(3);
  expect(logs().match(/scout +2 of 14 batches could not be scanned; their files are not covered tonight\n/g)).toHaveLength(1);
  expect(await worker('hunt', 'hunt:1')).toBeUndefined();
  expect(boundary.hunt).toHaveBeenCalledOnce();
});

it('does not scan failed batches again after the deadline', async () => {
  shift.deadline = Date.now() - 1;
  boundary.candidates.mockReturnValue(scan(1, 1));
  expect(await worker('scout')).toBeUndefined();
  expect(boundary.scout).toHaveBeenCalledOnce();
});

it('passes the journaled exclusions to Hunt on each round with earlier copies', async () => {
  const clone = join(dir, 'work', 'fixture', 'scout');
  const copy = join(dir, 'earlier');
  mkdirSync(join(clone, 'src/add'), { recursive: true });
  mkdirSync(copy);
  writeFileSync(join(clone, 'src/add/index.ts'), 'a + b\n');
  await git(['init', '--quiet'], clone);
  await git(['add', '--', '.'], clone);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Scan'], clone);
  const sha = (await git(['rev-parse', 'HEAD'], clone)).trim();
  const survivors = summarizeSurvivors([mutant(1)]);
  const key = survivors[0]?.key;
  const summary = JSON.stringify({ target: 'fixture', sha, survivors });
  writeFileSync(join(dir, 'survivors.json'), summary);
  writeFileSync(join(copy, 'survivors.json'), summary);
  writeFileSync(join(copy, 'outcomes.jsonl'), JSON.stringify({ target: 'fixture', sha, key, verdict: 'equivalent' }));
  boundary.candidates.mockReturnValue({ sha, survivors });
  expect(await worker('scout')).toBeUndefined();
  expect(await worker('hunt', 'hunt:1', [copy])).toBeUndefined();
  rmSync(copy, { recursive: true });
  expect(await worker('hunt', 'hunt:2', [copy])).toBeUndefined();
  expect(boundary.hunt.mock.calls.map((call) => (call[5] as HuntOptions).excluded)).toEqual([new Set([key]), new Set([key])]);
  expect(logs().match(/system +1 survivor skipped: settled by the earlier night/g)).toHaveLength(1);
}, 30_000);

it('records ChatGPT sign-in separately, passes the recheck time to the parent, and ships independently', async () => {
  boundary.candidates.mockReturnValue({ sha: 'scanned', batchIds: ['proof'], survivors: [] });
  expect(await worker('scout')).toBeUndefined();
  const key = 'src/add/index.ts:1:1';
  boundary.hunt.mockImplementation(async (_cwd: string, current: NightSettings['hunt'], _limit: number, _runner: unknown,
    report: (unfinished: { key: string; error: string }[]) => void, queue: HuntOptions) => {
    expect(await queue.admit?.(key)).toBe(true);
    const { ModelInterruption } = await import('../tirion.js');
    const fail = () => Promise.reject(new ModelInterruption('provider', chatgptSignOut));
    try { await current.plan?.('reviewer', current.reviewer, fail, undefined, undefined, { id: key, review: { key, kind: 'test' } }); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      await queue.onResult?.(key, 'request', error.message, 'reviewer');
      report([{ key, error: error.message }]);
    }
  });
  expect(await worker('hunt', 'hunt:1')).toBeUndefined();
  const history = await rows();
  expect(pauseHistory(history)).toEqual([]);
  const signIn = pauseHistory(history, 'sign-in-check:')[0];
  expect(signIn).toMatchObject({ account: 'chatgpt', end: null, review: { key, kind: 'test' } });
  expect(history.find(({ stepId }) => stepId === 'hunt:1')?.result).toEqual({ started: 1, remaining: 1, signInRetryAt: signIn?.until });
  expect(logs()).toContain('needs you: run tirion auth login chatgpt');
  expect(logs()).not.toMatch(/TIRION_CREDENTIAL|provider failed|paused:/);
  expect(readFileSync(join(dir, 'provider-errors.jsonl'), 'utf8')).not.toContain('TIRION_CREDENTIAL');
  boundary.ship.mockImplementationOnce(async (_cwd: string, _ship: unknown, opts: ShipOptions) => {
    await opts.onAccess?.('GitHub', 'push', 'unexpected diagnostic');
    await opts.onAccess?.('GitHub', 'push');
    await opts.onAccess?.('GitHub', 'push', 'Remote Git push was refused (HTTP 403). Check repository access and token permissions.');
    await opts.onAccess?.('GitHub', 'push');
    await opts.onAccess?.('SonarQube', 'access');
    await opts.recordTime?.({ role: 'shipping', keys: [key], elapsedMs: 100, delivery: 'pr' });
    opts.onDeferred?.('first');
  }).mockImplementationOnce((_cwd: string, _ship: unknown, opts: ShipOptions) => {
    expect(opts.skipBatches?.has('first')).toBe(true);
    expect(opts.agentSettings?.().reviewer).toEqual({ profile: 'chatgpt', model: 'r' } satisfies ModelSettings);
  });
  expect(await worker('ship', 'ship:1')).toBeUndefined();
  expect(boundary.ship).toHaveBeenCalledTimes(2);
  expect((await rows()).filter(({ stepId }) => stepId.startsWith('ship-access:'))).toHaveLength(3);
  expect(logs()).toContain('needs you: check the GitHub token and repository permissions');
}, 30_000);
