import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openScoutJournal } from '../journal.js';
import { verifyLedger } from '../ledger.js';
import { nightStep, runNight, type NightServices } from '../night/index.js';
import { parseNightSettings } from '../night/settings.js';
import { nightLabel } from '../scout/log.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Facts } from './facts.js';
import { runReporter } from './index.js';
import { compareReports } from './measure.js';

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'gs-report-')); });
afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

describe('morning report', () => {
  it('finishes a short fake night, rejects invented numbers and seals both reports and the log', async () => {
    const start = new Date(2026, 6, 11, 20).getTime();
    let now = start;
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r', GS_REPORT_MODEL: 'p/report' }, cwd, ['--for', '20m']);
    const run = vi.fn(() => Promise.reject(new Error('No shipped PRs to measure')));
    const capture = vi.fn(({ cwd: input }: { cwd: string }) => {
      expect(readFileSync(join(input, 'facts.json'), 'utf8')).toContain('"target": "demo"');
      return Promise.resolve({ stdout: JSON.stringify({ outcome: { status: 'completed' },
        final_text: JSON.stringify({ opening: 'A quiet 983421 hours.', headline: 'Nothing escaped.', holes: [] }), usage: { session: { input_tokens: 28, output_tokens: 9 } } }),
      stderr: '', code: 0, signal: null });
    });
    const runner: CaptureRunner = { run, capture };
    const jobs: string[] = [];
    const services: NightServices = { now: () => now, sleep: (ms) => { now += ms; return Promise.resolve(); }, preflight: () => Promise.resolve(),
      connected: () => Promise.resolve(true), progress: () => Promise.resolve(0), log: () => {}, heartbeat: () => Promise.resolve(() => Promise.resolve()),
      async execute(job) {
        jobs.push(job.phase);
        if (job.phase === 'reporter') {
          const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', job.shift.date);
          try {
            await runReporter(cwd, settings, journal, job.shift, runner);
            await runReporter(cwd, settings, journal, job.shift, runner);
          } finally { journal.close(); }
        }
        return job.phase === 'hunt' ? { started: 0, remaining: 0 } : {};
      } };
    await runNight({ ...settings, target: settings.name }, services);
    expect(jobs).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    const name = nightLabel('2026-07-11', 'demo');
    const text = readFileSync(join(cwd, 'runs', `report-${name}.md`), 'utf8');
    expect(text).toContain('No tests were shipped this night.');
    expect(text).not.toContain('983421');
    const facts = JSON.parse(readFileSync(join(cwd, 'runs', `report-${name}.json`), 'utf8')) as Facts;
    expect(facts.models).toMatchObject([{ name: 'p/report', calls: 1, tokens: { input_tokens: 28, output_tokens: 9 } }]);
    expect(facts.measurement.after).toBeNull();
    expect(verifyLedger(settings.stateDir).count).toBe(2);
  });

  it('uses the template without a retry and lists pauses, restarts and unfinished survivors', async () => {
    const min = 60_000;
    const start = new Date(2026, 6, 11, 13, 25, 50).getTime();
    const shift = { date: '2026-07-11', start, deadline: start + 150 * min, roundSize: 2, max: null };
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r', GS_REPORT_MODEL: 'p/report' }, cwd);
    mkdirSync(settings.stateDir);
    const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', shift.date);
    const night = await openScoutJournal(settings.stateDir, 'night:demo', shift.date);
    const capture = vi.fn(() => Promise.resolve({ stdout: '', stderr: 'report service unavailable', code: 75, signal: null }));
    try {
      const key = 'src/example/index.ts:1:2';
      await nightStep(journal, `hunt:1:admitted:${key}`, () => true);
      await nightStep(journal, `hunt:1:survivor-result:${key}`, () => ({ index: 0, key, kind: 'timeout', reason: 'timed out' }));
      const reason = "Claude Code isn't signed in · sign in with claude auth login";
      const pause = { start, end: null, step: 0, until: start + 5 * min, role: 'reviewer', reason };
      await nightStep(journal, 'provider-pause:1', () => pause);
      await nightStep(journal, 'provider-pause:2', () => ({ ...pause, step: 1, until: start + 15 * min }));
      await nightStep(journal, 'provider-pause:3', () => ({ ...pause, step: 2, until: start + 35 * min }));
      await nightStep(journal, 'provider-pause:4', () => ({ ...pause, step: 2, end: start + 36 * min + 10_000 }));
      const other = { ...pause, start: start + 75 * min, reason: 'Unavailable' };
      await nightStep(journal, 'provider-pause:5', () => other);
      await nightStep(journal, 'provider-pause:6', () => ({ ...other, step: 1, reason: 'Rate limited' }));
      await nightStep(journal, 'provider-pause:7', () => ({ ...other, step: 2, reason: 'Also failed' }));
      await nightStep(journal, 'provider-pause:8', () => ({ ...other, step: 2, end: shift.deadline }));
      await nightStep(journal, 'call:fixture', () => ({ role: 'reviewer', profile: 'p', model: 'r', started: start, elapsed: 75 * min,
        status: 'completed', tokens: null, blockedUntil: null, reason: null }));
      await nightStep(night, 'restart:fixture', () => 'night restarted at 03:03:45');
      await runReporter(cwd, settings, journal, shift, { capture, run: () => Promise.reject(new Error('No measurement expected')) });
      const path = join(cwd, 'runs', `report-${nightLabel(shift.date, settings.name)}`);
      const text = readFileSync(`${path}.md`, 'utf8');
      expect(text).toContain('1 survivor started, 0 finished, 1 left unfinished');
      expect(text).toContain(`${key}: unfinished: timed out`);
      expect(text).toContain('night restarted at 03:03:45');
      const incidents = text.split('## What went wrong')[1]?.split('## Time and proof')[0];
      expect(incidents?.trim().split('\n')).toEqual([
        `- 13:25 to 14:02 (36 min): reviewer, ${reason}; 3 tries`,
        '- 14:40 to 15:55 (1 hour 15 min): reviewer, Unavailable; Rate limited; 3 tries',
        `- ${key}: unfinished: timed out`,
        '- night restarted at 03:03:45',
        '- Report wording call failed; used the plain template.',
      ]);
      expect(text).toContain('p/r: 1 call, 1 hour 15 min');
      expect(text).not.toMatch(/\d+ (?:ms|s)\b/);
      expect(text).toContain('Report wording call failed; used the plain template.');
      expect(capture).toHaveBeenCalledOnce();
    } finally { journal.close(); night.close(); }
  });

  it('compares measured scores only over identical scored mutant identities', () => {
    const file = 'src/add/index.ts';
    const before = new Map([[file, [{ identity: 'one', status: 'Survived' }, { identity: 'two', status: 'NoCoverage' }]]]);
    const after = new Map([[file, [{ identity: 'two', status: 'NoCoverage' }, { identity: 'one', status: 'Killed' }]]]);
    expect(compareReports([file], before, after)).toMatchObject({ before: { percent: 0 }, after: { percent: 50 } });
    expect(compareReports([file], before, new Map()).after).toBeNull();
  });
});
