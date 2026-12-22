import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JsonValue } from '@future-agi/omega-core';
import { activity, openScoutJournal } from '../journal.js';
import { createServices } from './services.js';
import { parseNightSettings } from './settings.js';
import { quarterHour, type Job } from './index.js';

const { spawn, health } = vi.hoisted(() => ({ spawn: vi.fn(), health: vi.fn() }));
vi.mock('node:child_process', async (load) => ({ ...await load<typeof import('node:child_process')>(), spawn }));
vi.mock('../tirion.js', async (load) => ({ ...await load<typeof import('../tirion.js')>(), checkModelHealth: health }));

const date = '2026-07-11';
let dir: string;
let services: ReturnType<typeof createServices>;
let job: Job;

function child(code = 0, signal: string | null = null, message = '') {
  const events = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  queueMicrotask(() => {
    if (message) events.stderr.write(message);
    events.emit('close', code, signal);
    events.stderr.destroy();
  });
  return events;
}

beforeEach(() => {
  spawn.mockReset().mockImplementation(() => child());
  health.mockReset().mockResolvedValue({});
  dir = mkdtempSync(join(tmpdir(), 'gs-services-'));
  const settings = parseNightSettings({ GS_STATE_DIR: dir, GS_WRITER_PROFILE: 'fixture', GS_WRITER_MODEL: 'writer',
    GS_REVIEWER_PROFILE: 'fixture', GS_REVIEWER_MODEL: 'reviewer', GS_REPORT_MODEL: 'fixture/reporter' }, process.cwd());
  services = createServices(dir, settings);
  const start = Date.now() - 1000;
  job = { phase: 'hunt', id: 'hunt:1', limit: 2, shift: { date, start, deadline: start + 60_000, max: null, roundSize: 2 } };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

async function save(phase: string, epoch: string, values: Record<string, JsonValue>) {
  const journal = await openScoutJournal(dir, `${phase}:date-fns`, epoch);
  try { await journal.run(Object.entries(values).map(([id, result]) => activity(id, () => ({ result })))); }
  finally { journal.close(); }
}

const log = (root: string) => readdirSync(join(root, 'runs')).map((name) => readFileSync(join(root, 'runs', name), 'utf8')).join('\n');

it('checks executable versions without passing remote tokens, and probes each configured login', async () => {
  vi.stubEnv('GS_GITHUB_TOKEN', 'fixture-token');
  vi.stubEnv('GS_EARLIER_STATES', 'private source paths');
  await services.preflight();
  expect(spawn).toHaveBeenCalled();
  for (const [, args, options] of spawn.mock.calls as [string, string[], { env: NodeJS.ProcessEnv; timeout?: number }][]) {
    expect(args.join(' ')).toContain('--version');
    expect(options.env.GS_GITHUB_TOKEN).toBeUndefined();
    expect(options.env.GS_EARLIER_STATES).toBeUndefined();
    expect(options.timeout).toBe(10_000);
  }
  spawn.mockImplementationOnce(() => child(1, null, 'missing tool\n'));
  await expect(services.preflight()).rejects.toThrow('Night requires a working git executable.');
  const messages = vi.fn();
  await services.checkLogins({ duration: 60_000 }, messages);
  expect(health).toHaveBeenCalledTimes(3);
  expect(messages).toHaveBeenCalledWith('logins checked: fixture ok');
});

it('trusts the durable phase receipt after a child interruption and counts only completed work', async () => {
  vi.stubEnv('GS_SONAR_TOKEN', 'fixture-token');
  spawn.mockImplementation(() => child(1, 'SIGTERM', 'interrupted\n'));
  await expect(services.execute(job)).rejects.toThrow('SIGTERM: interrupted');
  await save('night-phase', date, { 'hunt:1': { started: 2 }, 'call:one': {}, 'sign-in-check:1': {}, 'time:one': {}, 'report-log-frozen': {} });
  await save('hunt', 'scanned-base', { finished: {} });
  await expect(services.execute(job)).resolves.toEqual({ started: 2 });
  const last = spawn.mock.lastCall as [string, string[], { env: NodeJS.ProcessEnv }] | undefined;
  expect(last?.[0]).toBe(process.execPath);
  expect(last?.[1]).toContain(JSON.stringify(job));
  expect(last?.[2].env.GS_SONAR_TOKEN).toBe('fixture-token');
  await expect(services.progress(job)).resolves.toBe(3);
  spawn.mockImplementation(() => child());
  const reporter: Job = { ...job, phase: 'reporter', id: 'reporter' };
  await expect(services.execute(reporter)).rejects.toThrow('Missing child result for reporter');
  await save('night-phase', date, { 'report-sealed': {} });
  await expect(services.execute(reporter)).resolves.toEqual({});
});

it('ends the log with the report failure and its exit status', async () => {
  await services.reportFailed?.(job.shift, 'disk write failed');
  expect(log(dir).trimEnd().split('\n').at(-1)).toMatch(/Report failed: disk write failed; exit status 1; shift .*; 0 survivors judged, 0 mutants killed, 0 tests approved, 0 PRs\.$/);
});

it('records heartbeat progress, announces a saved pause, and leaves a frozen report log alone', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await save('night', date, { start: { start: job.shift.start } });
  await save('hunt', 'scan', { 'src/add/index.ts:1': { verdict: 'approved', attempts: [{ verification: { verdict: 'accepted', addedTests: 2 } }] },
    'src/add/index.ts:2': { verdict: 'possible-bug', attempts: [] }, 'src/sub/index.ts:1': { verdict: 'approved', attempts: [{ verification: { verdict: 'accepted' } }] } });
  await save('ship', date, { 'pr-opened:one': { pr: { number: 1 } }, 'pr-opened:missing': {},
    'shipment:one': { pr: { number: 1 }, survivors: ['one', 'two', 'one'] } });
  const tick = async () => {
    const stop = await services.heartbeat(date);
    vi.advanceTimersByTime(quarterHour);
    await stop();
  };
  await tick();
  expect(log(dir)).toContain('still working: 3 survivors judged, 2 tests approved, 1 PR open, 2 mutants killed');
  await save('night-phase', date, { 'provider-pause:1': { start: job.shift.start, until: job.shift.start + 5000, end: null } });
  await tick();
  const before = log(dir);
  expect(before).toContain('paused since');
  await save('night-phase', date, { 'report-log-frozen': true });
  await tick();
  expect(log(dir)).toBe(before);
});

it('waits for the pending monitor probe on stop and records its failure once', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let reject: (reason: Error) => void = () => {};
  const probe = vi.fn(() => new Promise<boolean>((_resolve, fail) => { reject = fail; }));
  const stop = services.monitor?.(date, probe);
  vi.advanceTimersByTime(25_000);
  expect(probe).toHaveBeenCalledOnce();
  const stopped = stop?.();
  reject(new Error('fixture failure'));
  await stopped;
  expect(log(dir)).toContain('network check failed: Error: fixture failure');
  vi.advanceTimersByTime(10_000);
  expect(probe).toHaveBeenCalledOnce();
});

it('heads only the remote origin and treats a transport error as offline', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status: 403 })).mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', fetch);
  await expect(services.connected(100)).resolves.toBe(true);
  await expect(services.connected()).resolves.toBe(false);
  expect(fetch).toHaveBeenCalledWith('https://github.com', expect.objectContaining({ method: 'HEAD' }));
});
