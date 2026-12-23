import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { journalRecords, openScoutJournal } from '../journal.js';
import { ledgerPath, openProofLedger } from '../ledger.js';
import { ModelInterruption } from '../tirion.js';
import { collectEvidence } from '../reporter/facts.js';
import { planCalls } from './limits.js';
import { nightStartError, nightStep, runNight, type Job, type NightOptions, type NightServices } from './index.js';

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
      checkLogins: vi.fn(() => Promise.resolve()), connected: vi.fn(() => Promise.resolve(true)), progress: () => Promise.resolve(0),
      execute(job) { jobs.push(job); return Promise.resolve(job.phase === 'hunt' ? { started: 0, remaining: 0 } : {}); },
      log(_date, message) { messages.push(message); }, heartbeat: () => Promise.resolve(() => Promise.resolve()) };
  });
  let recovery: Promise<void> | undefined;
  afterEach(async () => {
    try { await recovery?.catch(() => undefined); }
    finally {
      recovery = undefined;
      rmSync(options.stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 60_000);

  it('retries a busy journal write while recording a phase failure without stopping the night', async () => {
    const execute = services.execute;
    let scoutFailures = 0;
    services.execute = (job) => job.phase === 'scout' && scoutFailures++ === 0
      ? Promise.reject(new Error('Scan interrupted')) : execute(job);
    const save = vi.spyOn(SqliteOmegaDurableTaskJournalStore.prototype, 'save');
    const log = services.log.bind(services);
    services.log = (date, message) => {
      log(date, message);
      if (message.includes('Scan interrupted')) {
        save.mockRejectedValueOnce(Object.assign(new Error('database is locked'), { errcode: 5 }));
      }
    };
    try {
      await expect(runNight(options, services)).resolves.toBe('finished');
      expect(save.mock.calls.filter(([record]) => record.stepId === 'scout:attempt:1:failure' && record.status === 'succeeded')).toHaveLength(2);
      expect(scoutFailures).toBe(2);
      expect(messages.filter((message) => message.includes('Scan interrupted'))).toHaveLength(1);
      expect(messages).toContain('State journal busy while saving scout:attempt:1:failure; retrying the write.');
      expect(jobs.map(({ phase }) => phase)).toContain('reporter');
    } finally { save.mockRestore(); }
  });

  it('resumes a final report failure without restarting logging or workers', async () => {
    const execute = services.execute;
    services.execute = (job) => job.phase === 'reporter' ? Promise.reject(new Error('disk write failed')) : execute(job);
    services.reportFailed = vi.fn(() => Promise.reject(new Error('stopped while finalizing the log')));
    await expect(runNight(options, services)).rejects.toThrow('stopped while finalizing the log');
    const previous = messages.slice();
    const reportFailed = vi.fn(() => Promise.resolve());
    services.reportFailed = reportFailed;
    expect(await runNight(options, services)).toBe('report unavailable');
    expect(reportFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ start }), 'disk write failed');
    expect(messages).toEqual(previous);
    expect(await runNight(options, services)).toBe('already finished');
  });

  it('finishes an empty night and refuses to re-run a completed shift', async () => {
    expect(await runNight(options, services)).toBe('finished');
    expect(jobs.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    expect(existsSync(join(options.stateDir, 'earlier'))).toBe(false);
    expect(messages).toContain('no survivors left to hunt');
    expect(await runNight(options, services)).toBe('already finished');
    expect(jobs).toHaveLength(5);
  });

  it.each([
    [[], []],
    [['Writer'], ['no fallback model for the Writer; if its plan runs out, the crew waits']],
    [['Reviewer'], ['no fallback model for the Reviewer; if its plan runs out, the crew waits']],
    [['Writer', 'Reviewer'], ['no fallback model for the Writer or the Reviewer; if either plan runs out, the crew waits']],
  ])('says once, and not on a restart, which roles have no fallback model (%#)', async (noFallback, lines) => {
    services.noFallback = noFallback;
    services.afterStep = (id) => { if (id === 'scout') throw new Error('interrupted'); };
    await expect(runNight(options, services)).rejects.toThrow('interrupted');
    const said = () => messages.filter((message) => message.startsWith('no fallback model'));
    expect(said()).toEqual(lines);
    delete services.afterStep;
    expect(await runNight(options, services)).toBe('finished');
    expect(said()).toEqual(lines);
  });

  it('passes journaled copies to Hunt after a restart without copying the source again', async () => {
    const earlier = mkdtempSync(join(tmpdir(), 'gs-night-source-'));
    try {
      const ledger = openProofLedger(earlier);
      ledger.close?.();
      writeFileSync(join(earlier, 'outcomes.jsonl'), 'first snapshot');
      const configured = { ...options, earlierStates: [earlier] };
      services.afterStep = (id) => { if (id === 'start') throw new Error('interrupted'); };
      await expect(runNight(configured, services)).rejects.toThrow('interrupted');
      writeFileSync(join(earlier, 'outcomes.jsonl'), 'updated original');
      delete services.afterStep;
      await expect(runNight(configured, services)).resolves.toBe('finished');
      const copy = join(options.stateDir, 'earlier', '1');
      expect(jobs.find(({ phase }) => phase === 'hunt')?.earlierCopies).toEqual([copy]);
      expect(readFileSync(join(copy, 'outcomes.jsonl'), 'utf8')).toBe('first snapshot');
      expect((await journalRecords(options.stateDir, 'earlier-states')).filter(({ status }) => status === 'succeeded')).toHaveLength(1);
      // A replay must not silently proceed if the completed snapshot has become corrupt.
      writeFileSync(ledgerPath(copy), 'broken copy');
      now += 24 * 60 * 60_000;
      jobs.length = 0;
      await expect(runNight(configured, services)).rejects.toThrow(/earlier state proof ledger failed its integrity check/i);
      expect(jobs).toEqual([]);
    } finally { rmSync(earlier, { recursive: true, force: true }); }
  });

  it('refuses a corrupt earlier ledger before creating the shift or running any workers', async () => {
    const earlier = mkdtempSync(join(tmpdir(), 'gs-night-corrupt-'));
    try {
      writeFileSync(ledgerPath(earlier), 'not SQLite');
      await expect(runNight({ ...options, earlierStates: [earlier] }, services)).rejects.toThrow(/earlier state proof ledger failed its integrity check/i);
      expect(jobs).toEqual([]);
      expect(await journalRecords(options.stateDir, 'night:demo')).toEqual([]);
      expect(services.checkLogins).not.toHaveBeenCalled();
    } finally { rmSync(earlier, { recursive: true, force: true }); }
  });

  it('checks logins before recording the start or scanning', async () => {
    services.checkLogins = vi.fn(() => Promise.reject(new Error('login unavailable')));
    const connected = vi.fn(() => Promise.resolve(true));
    services.connected = connected;
    await expect(runNight(options, services)).rejects.toThrow('login unavailable');
    expect(services.checkLogins).toHaveBeenCalledExactlyOnceWith({ duration: options.duration }, expect.any(Function));
    expect(await journalRecords(options.stateDir, 'night:demo')).toEqual([]);
    expect(jobs).toEqual([]);
    expect(connected).not.toHaveBeenCalled();
  });

  it('summarizes journal timings by role and credits shared shipping time only once globally', async () => {
    const normal = services.execute;
    services.execute = async (job) => {
      if (job.phase === 'hunt') {
        const journal = await openScoutJournal(options.stateDir, 'night-phase:demo', job.shift.date);
        try {
          await nightStep(journal, 'time:writer', () => ({ role: 'writer', keys: ['a'], elapsedMs: 30_000 }));
          await nightStep(journal, 'time:verifier', () => ({ role: 'verifier', keys: ['a'], elapsedMs: 60_000 }));
          await nightStep(journal, 'time:reviewer', () => ({ role: 'reviewer', keys: ['a'], elapsedMs: 90_000 }));
          await nightStep(journal, 'time:combine', () => ({ role: 'shipping', delivery: 'delivery', keys: ['a', 'b'], elapsedMs: 60_000 }));
          await nightStep(journal, 'time:gate', () => ({ role: 'shipping', delivery: 'delivery', keys: ['a', 'b'], elapsedMs: 120_000 }));
          await nightStep(journal, 'provider-pause:1', () => ({ start, end: start + 120_000 }));
        } finally { journal.close(); }
        now += 360_000;
      }
      return normal(job);
    };
    await runNight(options, services);
    expect(jobs.at(-1)?.shift.timeSpent).toEqual({
      roles: { writer: { minutes: 0.5, count: 1 }, verifier: { minutes: 1, count: 1 }, reviewer: { minutes: 1.5, count: 1 }, shipping: { minutes: 3, count: 1 } },
      survivors: { a: { writer: 0.5, verifier: 1, reviewer: 1.5, shipping: 3 }, b: { writer: 0, verifier: 0, reviewer: 0, shipping: 3 } },
      pausedMinutes: 2, networkWaitMinutes: 0,
    });
    expect(messages).toContain('shipping time: 3 min (1 delivery)');
  });

  it('ships each round and limits the last round to the remaining survivor budget', async () => {
    options.max = 3;
    services.execute = (job) => { jobs.push(job); return Promise.resolve(job.phase === 'hunt' ? { started: job.limit, remaining: job.limit === 1 ? 0 : 20 } : {}); };
    await runNight(options, services);
    expect(jobs.map(({ id, limit }) => [id, limit])).toEqual([
      ['scout', 0], ['analyst', 0], ['hunt:1', 2], ['ship:1', 0], ['hunt:2', 1], ['ship:2', 0], ['reporter', 0],
    ]);
  });

  it.each(['start', 'announced', 'scout:attempt:1', 'scout', 'analyst:attempt:1', 'analyst', 'round:1', 'hunt:1:attempt:1', 'hunt:1',
    'ship:1:attempt:1', 'ship:1', 'exhausted', 'reporter:attempt:1', 'reporter', 'finished'])('recovers after interruption at %s', (cut) => {
    const state = options;
    const worker = services;
    const executed = jobs;
    recovery = (async () => {
      worker.afterStep = (id) => { if (id === cut) throw new Error('interrupted'); };
      await expect(runNight(state, worker)).rejects.toThrow('interrupted');
      delete worker.afterStep;
      await runNight(state, worker);
      expect(executed.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    })();
    return recovery;
  }, 30_000);

  it('ships ready work before waiting to recheck a sign-in', async () => {
    const normal = services.execute;
    services.execute = (job) => {
      if (job.id !== 'hunt:1') return normal(job);
      jobs.push(job);
      return Promise.resolve({ started: 1, remaining: 1, signInRetryAt: start + 5 * 60_000 });
    };
    const wait = services.sleep.bind(services);
    services.sleep = (ms) => {
      expect(jobs.map(({ id }) => id)).toEqual(['scout', 'analyst', 'hunt:1', 'ship:1']);
      return wait(ms);
    };
    await expect(runNight(options, services)).resolves.toBe('finished');
    expect(pauses).toEqual([5 * 60_000]);
    expect(jobs.map(({ id }) => id)).toEqual(['scout', 'analyst', 'hunt:1', 'ship:1', 'hunt:2', 'ship:2', 'reporter']);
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
    expect(services.checkLogins).toHaveBeenNthCalledWith(2, { deadline: start + options.duration }, expect.any(Function));
  });

  it('refuses a second start before it can check logins, write a journal step, or launch a worker', async () => {
    const normal = services.execute;
    services.execute = async (job) => {
      if (job.phase === 'scout') {
        const database = join(options.stateDir, 'journal.sqlite');
        const before = readFileSync(database);
        const messagesBefore = [...messages];
        const second = runNight(options, services);
        await expect(second).rejects.toMatchObject({ errcode: 5 });
        await expect(second).rejects.toThrow(/locked/i);
        expect(await second.catch(nightStartError)).toBe('A night shift is already running in this state directory.');
        expect(readFileSync(database)).toEqual(before);
        expect(messages).toEqual(messagesBefore);
        expect(services.checkLogins).toHaveBeenCalledOnce();
        expect(jobs).toEqual([]);
        expect(pauses).toEqual([]);
      }
      return normal(job);
    };
    expect(await runNight(options, services)).toBe('finished');
  });

  it('stops before scanning on low disk and still writes the report', async () => {
    services.checkDisk = vi.fn(() => 'Night needs at least 2 GiB free at state.');
    expect(await runNight(options, services)).toBe('finished');
    expect(services.checkDisk).toHaveBeenCalledOnce();
    expect(services.checkLogins).not.toHaveBeenCalled();
    expect(jobs.map(({ id }) => id)).toEqual(['reporter']);
    expect(messages).toContain('Night needs at least 2 GiB free at state.');
  });

  it('checks free space before each new round and stops starting work when temp is low', async () => {
    const checked: string[][] = [];
    services.checkDisk = () => {
      checked.push(jobs.map(({ id }) => id));
      return checked.length === 3 ? 'Night needs at least 2 GiB free at temp.' : null;
    };
    const normal = services.execute;
    services.execute = (job) => {
      if (job.phase !== 'hunt') return normal(job);
      jobs.push(job);
      return Promise.resolve({ started: 1, remaining: 3 });
    };
    expect(await runNight(options, services)).toBe('finished');
    expect(checked).toEqual([[], ['scout', 'analyst'], ['scout', 'analyst', 'hunt:1', 'ship:1']]);
    expect(jobs.map(({ id }) => id)).toEqual(['scout', 'analyst', 'hunt:1', 'ship:1', 'reporter']);
    expect(messages).toContain('Night needs at least 2 GiB free at temp.');
  });

  it('does not adopt a rehearsal journal on an official restart', async () => {
    services.afterStep = (id) => { if (id === 'announced') throw new Error('interrupted rehearsal'); };
    await expect(runNight({ ...options, rehearsal: true }, services)).rejects.toThrow('interrupted rehearsal');
    delete services.afterStep;
    const before = await journalRecords(options.stateDir, 'night:demo');
    const messagesBefore = [...messages];
    await expect(runNight({ ...options, rehearsal: false }, services)).rejects.toThrow(/rehearsal/i);
    expect(await journalRecords(options.stateDir, 'night:demo')).toEqual(before);
    expect(messages).toEqual(messagesBefore);
    expect(jobs).toEqual([]);
  });

  it('does not reuse completed rehearsal state for a later official night', async () => {
    expect(await runNight({ ...options, rehearsal: true }, services)).toBe('finished');
    now += 24 * 60 * 60_000;
    const before = [...jobs];
    await expect(runNight({ ...options, rehearsal: false }, services)).rejects.toThrow(/rehearsal/i);
    expect(jobs).toEqual(before);
  });

  it('uses the wall clock after waking during a round delay without starting another round', async () => {
    const normal = services.execute;
    services.execute = (job) => job.phase === 'hunt' ? Promise.resolve({ note: 'incomplete' }) : normal(job);
    services.sleep = (ms) => {
      pauses.push(ms);
      now = start + options.duration + 60_000;
      return Promise.resolve();
    };
    const execute = vi.spyOn(services, 'execute');
    expect(await runNight(options, services)).toBe('finished');
    expect(pauses).toEqual([300_000]);
    expect(execute.mock.calls.map(([job]) => job.id)).toEqual(['scout', 'analyst', 'hunt:1', 'ship:1', 'reporter']);
  });

  it('ships the last planned round after a restart at the deadline', async () => {
    const normal = services.execute;
    services.execute = (job) => {
      if (job.phase !== 'hunt') return normal(job);
      jobs.push(job);
      return Promise.resolve({ started: 1, remaining: 2 });
    };
    services.afterStep = (id) => { if (id === 'hunt:2') throw new Error('interrupted before shipping'); };
    await expect(runNight(options, services)).rejects.toThrow('interrupted before shipping');
    delete services.afterStep;
    now = start + options.duration;
    await runNight(options, services);
    expect(jobs.map(({ id }) => id)).toEqual(['scout', 'analyst', 'hunt:1', 'ship:1', 'hunt:2', 'ship:2', 'reporter']);
  });

  it('backs off repeated GitHub push failures and leaves a needs-you reason for the report', async () => {
    const normal = services.execute;
    services.execute = (job) => {
      if (job.phase !== 'ship') return normal(job);
      jobs.push(job);
      return Promise.reject(new Error('pushed: Remote Git push failed.'));
    };
    expect(await runNight(options, services)).toBe('finished');
    expect(pauses).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(jobs.filter(({ phase }) => phase === 'ship')).toHaveLength(5);
    expect(messages).toContain('ship:1 stopped: pushed: Remote Git push failed.; giving up this phase');
    const report = jobs.at(-1);
    expect(report?.phase).toBe('reporter');
    if (!report) throw new Error('Missing report job');
    const evidence = await collectEvidence(options.stateDir, options.target, report.shift);
    const issue = evidence.accountIssues.find(({ service }) => service === 'GitHub');
    expect(issue?.end).toBeNull();
    expect(issue?.action).toContain('push');
    expect(issue?.state).toContain('Remote Git push failed');
  });

  it('ships after a failed Hunt phase, then resumes hunting with growing round delays', async () => {
    options.duration = 60 * 60_000;
    const normal = services.execute;
    services.execute = (job) => {
      if (job.id === 'hunt:1' || job.id === 'hunt:2') { jobs.push(job); return Promise.reject(new Error('technical failure')); }
      return normal(job);
    };
    await runNight(options, services);
    expect(jobs.map(({ id }) => id)).toEqual(['scout', 'analyst', ...Array<string>(5).fill('hunt:1'), 'ship:1',
      ...Array<string>(5).fill('hunt:2'), 'ship:2', 'hunt:3', 'ship:3', 'reporter']);
    expect(pauses.filter((ms) => ms >= 300_000)).toEqual([300_000, 600_000]);
    expect(messages.filter((line) => line.includes('shipped what was ready'))).toHaveLength(2);
  });

  it('ships and reports when a provider wait reaches the deadline without a phase failure', async () => {
    options.duration = 2 * 60_000;
    const writer = { profile: 'fake', model: 'writer' };
    const normal = services.execute;
    const invoke = vi.fn(() => Promise.reject(new ModelInterruption('provider', 'unrecognized error')));
    services.execute = async (job) => {
      if (job.phase !== 'hunt') return normal(job);
      jobs.push(job);
      const plan = planCalls({ writer: { primary: writer }, reviewer: { primary: { profile: 'fake', model: 'reviewer' } } }, undefined, {
        now: () => services.now(), sleep: (ms) => services.sleep(ms), deadline: job.shift.deadline,
        connected: () => Promise.resolve(true), waitForNetwork: () => Promise.resolve(true),
        health: () => Promise.reject(new Error('Deadline should prevent the health call')), record: () => Promise.resolve(), raw: () => {}, pause: (_state, message) => { messages.push(message); return Promise.resolve(); },
      });
      await expect(plan.call('writer', writer, invoke)).rejects.toMatchObject({ kind: 'deadline' });
      return { started: 1, remaining: 1 };
    };
    expect(await runNight(options, services)).toBe('finished');
    expect(jobs.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    expect(messages.some((message) => message.includes('hunt:1 stopped'))).toBe(false);
    expect(invoke).toHaveBeenCalledOnce();
    expect(now).toBe(start + options.duration);
  });

  it('ends a network wait exactly at the deadline and still writes the report', async () => {
    options.duration = 25_000;
    services.connected = () => Promise.resolve(false);
    await runNight(options, services);
    expect(pauses).toEqual([10_000, 10_000, 5_000]);
    expect(jobs.map(({ id }) => id)).toEqual(['reporter']);
    expect(now).toBe(start + options.duration);
    expect(messages).toContain('network unavailable; waiting');
    expect(messages).toContain('paused: 0 min; network wait: 0.42 min');
    expect(jobs.at(-1)?.shift.timeSpent?.networkWaitMinutes).toBe(0.42);
  });

  it('lets Scout fail eight times, waits at most five minutes between tries, and then hunts', async () => {
    options.duration = 60 * 60_000;
    const normal = services.execute;
    let failures = 0;
    services.execute = (job) => job.phase === 'scout' && failures++ < 8 ? Promise.reject(new Error('clone failed')) : normal(job);
    expect(await runNight(options, services)).toBe('finished');
    expect(pauses).toEqual([10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
    expect(jobs.map(({ phase }) => phase)).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    expect(messages.some((message) => message.includes('giving up'))).toBe(false);
  });

  it('ends at the deadline with a report when Scout fails all night', async () => {
    const normal = services.execute;
    services.execute = (job) => job.phase === 'scout' ? Promise.reject(new Error('clone failed')) : normal(job);
    expect(await runNight(options, services)).toBe('finished');
    expect(now).toBe(start + options.duration);
    expect(jobs.map(({ phase }) => phase)).toEqual(['ship', 'reporter']);
  });

  it('replays an older night in which Scout already gave up', async () => {
    const journal = await openScoutJournal(options.stateDir, 'night:demo', '2026-07-11');
    try {
      await nightStep(journal, 'start', () => ({ date: '2026-07-11', start, deadline: start + options.duration, roundSize: 2, max: null }));
      for (let attempt = 1; attempt <= 5; attempt++) {
        await nightStep(journal, `scout:attempt:${String(attempt)}`, () => ({ progress: 0, start }));
        await nightStep(journal, `scout:attempt:${String(attempt)}:failure`, () => ({ streak: attempt, until: start, reason: 'clone failed', end: start }));
      }
      await nightStep(journal, 'scout', () => null);
    } finally { journal.close(); }
    expect(await runNight(options, services)).toBe('finished');
    expect(jobs.map(({ phase }) => phase)).toEqual(['analyst', 'hunt', 'ship', 'reporter']);
  });

  it('waits out a network outage and skips a phase after five failures without progress', async () => {
    services.connected = vi.fn(() => Promise.resolve(true)).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const normal = services.execute;
    services.execute = async (job) => {
      if (job.phase === 'analyst') throw new Error('exit 75');
      return normal(job);
    };
    await runNight(options, services);
    expect(pauses.filter(Boolean)).toEqual([10_000, 10_000, 10_000, 20_000, 40_000, 80_000]);
    expect(messages.filter((line) => line.startsWith('network'))).toEqual(['network unavailable; waiting', 'network restored']);
    expect(messages.filter((line) => line.includes('exit 75'))).toHaveLength(5);
    expect(jobs.at(-1)?.phase).toBe('reporter');
  });
});
