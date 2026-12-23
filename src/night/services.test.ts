import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JsonValue } from '@future-agi/omega-core';
import { activity, openScoutJournal } from '../journal.js';
import { createServices } from './services.js';
import { parseNightSettings } from './settings.js';
import { quarterHour, type Job } from './index.js';

const { spawn, health, records } = vi.hoisted(() => ({ spawn: vi.fn(), health: vi.fn(), records: vi.fn() }));
vi.mock('../journal.js', async (load) => ({ ...await load<typeof import('../journal.js')>(), journalRecords: records }));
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

beforeEach(async () => {
  records.mockReset().mockImplementation((await vi.importActual<typeof import('../journal.js')>('../journal.js')).journalRecords);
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

it.each([
  [{}, ['Writer', 'Reviewer']], [{ GS_WRITER_FALLBACK: 'p/spare' }, ['Reviewer']], [{ GS_REVIEWER_FALLBACK: 'p/spare' }, ['Writer']],
  [{ GS_WRITER_FALLBACK: 'p/spare', GS_REVIEWER_FALLBACK: 'p/other' }, []],
])('names the roles without a fallback model (%#)', (fallbacks, roles) => {
  const settings = parseNightSettings({ GS_STATE_DIR: dir, GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'writer',
    GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'reviewer', ...fallbacks }, process.cwd());
  expect(createServices(dir, settings).noFallback).toEqual(roles);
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

it('does not reject when the monitor cannot write its failure to the night log', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
  writeFileSync(join(dir, 'runs'), 'not a folder');
  const stop = services.monitor?.(date, () => Promise.reject(new Error('fixture failure')));
  vi.advanceTimersByTime(10_000);
  await expect(stop?.()).resolves.toBeUndefined();
  expect(printed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('network check failed: Error: fixture failure; could not write the night log: '));
});

async function passMinutes(count: number) {
  for (let minute = 0; minute < count; minute++) {
    vi.advanceTimersByTime(60_000);
    // Let this check finish before the next one is due.
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

it('stops a phase worker and its child after 90 minutes without a journal record', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubGlobal('fetch', () => Promise.resolve(new Response()));
  const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  spawn.mockImplementation((file: string, _args: string[], options: import('node:child_process').SpawnOptions) => real.spawn(file, ['-e', `
const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync('pids', process.pid + ' ' + child.pid + ' ');
setInterval(() => {}, 1000);
`], options));
  records.mockResolvedValue([]);
  const run = services.execute(job).then(() => 'finished', String);
  const file = join(dir, 'pids');
  await vi.waitFor(() => { expect(existsSync(file) && readFileSync(file, 'utf8')).toMatch(/ $/); }, { timeout: 10_000 });
  const alive = () => readFileSync(file, 'utf8').trim().split(' ').filter((pid) => {
    try { return process.kill(Number(pid), 0); } catch { return false; }
  });
  records.mockRejectedValueOnce(new Error('journal is busy'));
  await passMinutes(90);
  expect(printed).toHaveBeenCalledExactlyOnceWith('Worker check failed: Error: journal is busy');
  expect(alive()).toHaveLength(2);
  await passMinutes(1);
  expect(await run).toBe('Error: hunt:1 made no progress for 90 minutes');
  await vi.waitFor(() => { expect(alive()).toEqual([]); }, { timeout: 5000 });
});

it('does not count a pause, a sign-in wait, a network outage or time before a new record as silence', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const fetch = vi.fn(() => Promise.resolve(new Response()));
  vi.stubGlobal('fetch', fetch);
  const worker = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  spawn.mockReturnValue(worker);
  const row = (stepId: string, result: JsonValue, time = job.shift.start) => ({ stepId, status: 'succeeded', result, updatedAt: new Date(time).toISOString() });
  const pause = (end: number | null) => ({ start: job.shift.start, until: job.shift.deadline, end });
  job.shift.deadline = Date.now() + 60 * 60_000;
  const run = services.execute(job).then(() => 'finished', String);
  records.mockResolvedValue([row('provider-pause:1', pause(null))]);
  await passMinutes(100);
  records.mockResolvedValue([row('provider-pause:1', pause(null)), row('provider-pause:2', pause(job.shift.start)),
    row('sign-in-check:1', { ...pause(null), account: 'chatgpt' }), row('sign-in-check:2', { ...pause(job.shift.start), account: 'claude' })]);
  await passMinutes(100);
  expect(fetch).not.toHaveBeenCalled();
  records.mockResolvedValue([]);
  fetch.mockRejectedValue(new Error('offline'));
  await passMinutes(100);
  fetch.mockResolvedValue(new Response());
  await passMinutes(89);
  records.mockResolvedValue([row('attempt:1', {}, Date.now() + 1000)]);
  await passMinutes(90);
  worker.emit('close', 0, null);
  expect(await run).toBe('Error: Missing child result for hunt:1.');
});

it('heads only the remote origin and treats a transport error as offline', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status: 403 })).mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', fetch);
  await expect(services.connected(100)).resolves.toBe(true);
  await expect(services.connected()).resolves.toBe(false);
  expect(fetch).toHaveBeenCalledWith('https://github.com', expect.objectContaining({ method: 'HEAD' }));
});
