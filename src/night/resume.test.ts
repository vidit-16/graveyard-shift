import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { acquireLock } from '../scout/lock.js';
import type { NightOptions, NightServices, Phase } from './index.js';
import { keepNightGoing } from './resume.js';

const start = new Date(2026, 6, 11, 20).getTime();
let options: NightOptions;
let services: NightServices;
let now: number;
let phases: Phase[];
let messages: string[];
let sleeps: number[];
let printed: MockInstance<typeof console.error>;

beforeEach(() => {
  options = { stateDir: mkdtempSync(join(tmpdir(), 'gs-resume-')), target: 'demo', duration: 20 * 60_000, roundSize: 2, max: null };
  now = start;
  phases = [];
  messages = [];
  sleeps = [];
  printed = vi.spyOn(console, 'error').mockImplementation(() => {});
  services = { now: () => now, sleep(ms) { sleeps.push(ms); now += ms; return Promise.resolve(); },
    preflight: () => Promise.resolve(), checkLogins: () => Promise.resolve(),
    connected: () => Promise.resolve(true), progress: () => Promise.resolve(0),
    execute(job) { phases.push(job.phase); return Promise.resolve(job.phase === 'hunt' ? { started: 0, remaining: 0 } : {}); },
    log(_date, message) { messages.push(message); }, heartbeat: () => Promise.resolve(() => Promise.resolve()) };
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(options.stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('resumes after a busy journal and a failed log write, and finishes with one report', async () => {
  const save = vi.spyOn(SqliteOmegaDurableTaskJournalStore.prototype, 'save');
  const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
  const execute = services.execute;
  services.execute = (job) => {
    if (job.phase === 'analyst' && !phases.includes('analyst')) save.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    return execute(job);
  };
  let logFails = true;
  const log = services.log.bind(services);
  services.log = (date, message) => {
    if (logFails && message === 'no survivors left to hunt') { logFails = false; throw new Error('disk is full'); }
    log(date, message);
  };
  expect(await keepNightGoing(options, services)).toBe('finished');
  expect(phases.filter((phase) => phase === 'reporter')).toHaveLength(1);
  expect(phases.filter((phase) => phase === 'scout')).toHaveLength(1);
  expect(sleeps).toEqual([30_000, 30_000]);
  expect(printed.mock.calls).toEqual([
    ['The night stopped on an error (State journal is still busy while saving analyst.); trying again in 30 seconds.'],
    ['The night stopped on an error (exhausted: disk is full); trying again in 30 seconds.'],
  ]);
});

it('resumes with the network down, without a program check or a model call', async () => {
  const checkLogins = vi.fn<NightServices['checkLogins']>(() => Promise.resolve());
  services.checkLogins = checkLogins;
  const preflight = vi.fn(() => Promise.resolve());
  services.preflight = preflight;
  let failed = false;
  let offline = 0;
  const log = services.log.bind(services);
  services.log = (date, message) => {
    if (!failed && message.startsWith('shift started')) { failed = true; offline = 3; throw new Error('disk is full'); }
    log(date, message);
  };
  services.connected = () => Promise.resolve(offline-- <= 0);
  expect(await keepNightGoing(options, services)).toBe('finished');
  expect(preflight).toHaveBeenCalledOnce();
  // With a deadline, the login check only reads the local credentials file.
  expect(checkLogins.mock.calls.map(([launch]) => launch)).toEqual([{ duration: options.duration }, { deadline: start + options.duration }]);
  expect(sleeps).toEqual([30_000, 10_000, 10_000, 10_000]);
  expect(phases).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
});

it('does not retry an error at start-up', async () => {
  services.checkLogins = () => Promise.reject(new Error('Login check failed'));
  await expect(keepNightGoing(options, services)).rejects.toThrow('Login check failed');
  const release = acquireLock(join(options.stateDir, 'night-owner.sqlite'));
  try { await expect(keepNightGoing(options, services)).rejects.toMatchObject({ errcode: 5 }); }
  finally { release(); }
  expect(sleeps).toEqual([]);
  expect(printed).not.toHaveBeenCalled();
});

it('stops after five failures in a row without a new saved step', async () => {
  let runs = 0;
  services.heartbeat = () => { runs++; return Promise.reject(new Error('disk is full')); };
  await expect(keepNightGoing(options, services)).rejects.toThrow('disk is full');
  // The first run saved the start of the shift, so it does not count.
  expect(runs).toBe(6);
  expect(sleeps).toEqual(Array<number>(5).fill(30_000));
  expect(phases).toEqual([]);
});
