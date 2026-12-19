import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openScoutJournal } from '../journal.js';
import { verifyLedger } from '../ledger.js';
import { runNight, type NightServices } from '../night/index.js';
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

  it('compares measured scores only over identical scored mutant identities', () => {
    const file = 'src/add/index.ts';
    const before = new Map([[file, [{ identity: 'one', status: 'Survived' }, { identity: 'two', status: 'NoCoverage' }]]]);
    const after = new Map([[file, [{ identity: 'two', status: 'NoCoverage' }, { identity: 'one', status: 'Killed' }]]]);
    expect(compareReports([file], before, after)).toMatchObject({ before: { percent: 0 }, after: { percent: 50 } });
    expect(compareReports([file], before, new Map()).after).toBeNull();
  });
});
