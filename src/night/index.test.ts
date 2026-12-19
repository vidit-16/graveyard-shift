import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runNight, type Job, type NightOptions, type NightServices } from './index.js';

const start = new Date(2026, 6, 11, 20).getTime();

describe('night shift', () => {
  let options: NightOptions;
  let services: NightServices;
  let now: number;
  let jobs: Job[];
  let messages: string[];
  let pauses: number[];
  beforeEach(() => {
    options = { stateDir: mkdtempSync(join(tmpdir(), 'gs-night-')), target: 'demo', duration: 20 * 60_000, roundSize: 2, max: null };
    now = start;
    jobs = [];
    messages = [];
    pauses = [];
    services = { now: () => now, sleep(ms) { pauses.push(ms); now += ms; return Promise.resolve(); }, preflight: vi.fn(() => Promise.resolve()),
      connected: vi.fn(() => Promise.resolve(true)), progress: () => Promise.resolve(0),
      execute(job) { jobs.push(job); return Promise.resolve(job.phase === 'hunt' ? { started: 0, remaining: 0 } : {}); },
      log(_date, message) { messages.push(message); }, heartbeat: () => Promise.resolve(() => Promise.resolve()) };
  });
  afterEach(() => { rmSync(options.stateDir, { recursive: true, force: true }); });

  it('finishes an empty night and refuses to re-run a completed shift', async () => {
    expect(await runNight(options, services)).toBe('finished');
    expect(jobs.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    expect(messages).toContain('no survivors left to hunt');
    expect(await runNight(options, services)).toBe('already finished');
    expect(jobs).toHaveLength(5);
  });

  it('ships each round and limits the last round to the remaining survivor budget', async () => {
    options.max = 3;
    services.execute = (job) => { jobs.push(job); return Promise.resolve(job.phase === 'hunt' ? { started: job.limit, remaining: 20 } : {}); };
    await runNight(options, services);
    expect(jobs.map(({ id, limit }) => [id, limit])).toEqual([
      ['scout', 0], ['analyst', 0], ['hunt:1', 2], ['ship:1', 0], ['hunt:2', 1], ['ship:2', 0], ['reporter', 0],
    ]);
  });

  it.each(['start', 'announced', 'scout:attempt:1', 'scout', 'analyst:attempt:1', 'analyst', 'round:1', 'hunt:1:attempt:1', 'hunt:1',
    'ship:1:attempt:1', 'ship:1', 'exhausted', 'reporter:attempt:1', 'reporter', 'finished'])('recovers after interruption at %s', async (cut) => {
    services.afterStep = (id) => { if (id === cut) throw new Error('interrupted'); };
    await expect(runNight(options, services)).rejects.toThrow('interrupted');
    delete services.afterStep;
    await runNight(options, services);
    expect(jobs.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
  });

  it('refuses a concurrent owner and preserves the original deadline across noon', async () => {
    services.afterStep = (id) => { if (id === 'analyst') throw new Error('interrupted'); };
    const normal = services.execute;
    services.execute = async (job) => {
      if (job.phase === 'scout') await expect(runNight(options, services)).rejects.toThrow(/locked/i);
      return normal(job);
    };
    await expect(runNight(options, services)).rejects.toThrow('interrupted');
    delete services.afterStep;
    now += 20 * 60 * 60_000;
    await runNight({ ...options, duration: 100_000_000 }, services);
    expect(jobs.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'ship', 'reporter']);
    expect(jobs.at(-1)?.shift.deadline).toBe(start + options.duration);
  });

  it('waits out a network outage and skips a phase after five failures without progress', async () => {
    services.connected = vi.fn(() => Promise.resolve(true)).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const normal = services.execute;
    services.execute = async (job) => {
      if (job.phase === 'scout') throw new Error('exit 75');
      return normal(job);
    };
    await runNight(options, services);
    expect(pauses.filter(Boolean)).toEqual([10_000, 10_000, 10_000, 20_000, 40_000, 80_000]);
    expect(messages.filter((line) => line.startsWith('network'))).toEqual(['network unavailable; waiting', 'network restored']);
    expect(messages.filter((line) => line.includes('exit 75'))).toHaveLength(5);
    expect(jobs.at(-1)?.phase).toBe('reporter');
  });
});
