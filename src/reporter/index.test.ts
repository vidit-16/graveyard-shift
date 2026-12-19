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
import { collectEvidence, type Facts } from './facts.js';
import { runReporter } from './index.js';
import { compareReports } from './measure.js';
import { renderReport, validatedWording, wordingInput } from './render.js';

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
    const services: NightServices = { now: () => now, sleep: (ms) => { now += ms; return Promise.resolve(); }, preflight: () => Promise.resolve(), checkLogins: () => Promise.resolve(),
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

  it.each(['signed out', 'recovered', 'usage limit', 'outage'] as const)('reports account attention for %s', async (mode) => {
    const time = (minute: number) => new Date(2026, 6, 11, 22, minute).getTime();
    const shift = { date: '2026-07-11', start: time(30), deadline: time(55), roundSize: 2, max: null };
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'claude-plan', GS_REVIEWER_MODEL: 'r' }, cwd);
    const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', shift.date);
    try {
      const key = 'src/example/index.ts:1:2';
      const reason = mode === 'usage limit' ? 'usage limit reached' : mode === 'outage' ? 'HTTP 503' : "Claude Code isn't signed in · sign in with `claude auth login`";
      const call = { role: 'reviewer', profile: 'claude-plan', model: 'r', started: time(39), elapsed: 0, status: 'provider',
        reason, tokens: null, blockedUntil: null, review: { key, kind: 'test' } };
      await nightStep(journal, `hunt:1:admitted:${key}`, () => true);
      await nightStep(journal, 'call:first', () => call);
      await nightStep(journal, 'call:repeat', () => ({ ...call, role: 'health', started: time(44) }));
      await nightStep(journal, 'call:other-profile', () => ({ ...call, profile: 'other', role: 'writer', status: 'completed', started: time(45), reason: null }));
      if (mode === 'recovered') {
        await nightStep(journal, 'call:recovered', () => ({ ...call, model: 'another-model', role: 'health', status: 'completed', started: time(49), reason: null }));
      }
      await runReporter(cwd, settings, journal, shift, { capture: () => Promise.reject(new Error('No wording expected')),
        run: () => Promise.reject(new Error('No measurement expected')) });
      const path = join(cwd, 'runs', `report-${nightLabel(shift.date, settings.name)}`);
      const text = readFileSync(`${path}.md`, 'utf8');
      const facts = JSON.parse(readFileSync(`${path}.json`, 'utf8')) as Facts;
      if (mode === 'signed out') {
        expect(facts.accountIssues).toMatchObject([{ account: 'claude-plan', start: time(39), end: null, reviews: [{ key, kind: 'test' }] }]);
        const shipped = renderReport({ ...facts, shipping: [{ file: 'src/else/index.ts', pr: { url: 'file:///fixture', number: null },
          gate: 'failed', head: '', sha: null, base: null, pending: false, survivors: [], dropped: [] }] }, null);
        const needs = shipped.split('## Needs you')[1]?.split('## Holes closed')[0]?.trim();
        expect(needs).toMatch(/^- Sign in to Claude: run claude auth login\. Signed out since 22:39; 1 tested survivor is waiting for review\.\n- file:/);
        expect(shipped.indexOf('## Needs you')).toBeLessThan(shipped.indexOf('## Possible bugs found'));
      } else {
        expect(text).toContain('## Needs you\n\nNone recorded.');
        if (mode === 'recovered') {
          expect(text.split('## What went wrong')[1]).toContain('Claude was signed out from 22:39 to 22:49.');
          expect(facts.accountIssues).toMatchObject([{ start: time(39), end: time(49) }]);
        } else expect(facts.accountIssues).toEqual([]);
      }
    } finally { journal.close(); }
  });

  it('includes shipper token refusals, not a retryable GitHub rate limit', async () => {
    const state = join(cwd, 'state');
    const shift = { date: 'demo', start: Date.now() - 1000, deadline: Date.now() + 60_000, roundSize: 2, max: null };
    const journal = await openScoutJournal(state, 'ship:demo', 'demo');
    try {
      const failures = [
        ['pushed:src/a/index.ts', 'Remote Git push was refused (HTTP 403). Check repository access and token permissions.'],
        ['gate-issues:src/b/index.ts', 'SonarQube returned HTTP 401. Check the token and its permissions.'],
        ['pr-opened:src/b/index.ts', 'GitHub returned HTTP 403.'],
      ] as const;
      for (const [id, reason] of failures) {
        await expect(nightStep(journal, id, () => { throw new Error(reason); })).rejects.toThrow(reason);
      }
      const facts = await collectEvidence(state, 'demo', shift);
      expect(facts.accountIssues).toMatchObject([{ account: 'GitHub', end: null }, { account: 'SonarQube', end: null }]);
    } finally { journal.close(); }
  });

  it('accepts one fenced object and falls back independently for unsupported wording', () => {
    const raw = 'Attempt 1: mutant: Exact mutant at 55:34–55:36 was Survived.';
    const facts = {
      target: 'demo', counts: { started: 1, finished: 1, unfinished: 0, judged: 2, prs: 2 },
      shipping: ['set', 'add'].map((name) => ({ file: `src/${name}/index.ts`, pr: { url: `file:///example/${name}` }, survivors: [name], dropped: [] })),
      holes: ['set', 'add'].map((name) => ({ key: name, label: `${name} 55:34`, original: 'a + b', mutation: 'a - b' })),
      outcomes: [{ verdict: 'covered', label: 'set 55:34', rejections: [raw] }],
      shift: { start: 0 }, finished: 0, ledger: { count: 0 }, measurement: { files: [] },
      failedShipments: [], outstanding: [], pauses: [], waits: [], leftUnfinished: [], incidents: [], models: [], accountIssues: [],
    } as unknown as Facts;
    expect(wordingInput(facts)).toEqual({ target: 'demo', counts: facts.counts, prs: ['set', 'add'].map((name) => ({
      function: name, original: 'a + b', mutated: 'a - b', status: 'these changes are now caught by the new tests',
    })) });
    const opening = 'The new tests cover arithmetic behavior.';
    const sentence = 'The set function could have used the wrong operation before, but the new test now catches that.';
    const fenced = `Here is the result:\n\`\`\`json\n${JSON.stringify({ opening, headline: 'Improved the score.',
      holes: [sentence, 'The add function still doesn’t catch incorrect arithmetic.'] })}\n\`\`\`\nA note after the object.`;
    const validated = validatedWording(fenced, facts);
    expect(validated).toEqual({ opening, headline: null, holes: [sentence, null] });
    expect(validatedWording(`${fenced}\n${fenced}`, facts)).toBeNull();
    expect(validatedWording(JSON.stringify({ headline: 'Arithmetic tests landed.', holes: [sentence.replace('set', 'reset'), sentence] }), facts))
      .toEqual({ opening: null, headline: 'Arithmetic tests landed.', holes: [null, null] });
    const markdown = renderReport(facts, validated);
    expect(renderReport({ ...facts, counts: { ...facts.counts, approvedTests: 1, approvals: 1, prs: 1, judged: 1 } }, null))
      .toContain('1 test approved in 1 proposal; 1 PR opened.');
    expect(markdown).toContain(`${sentence} file:///example/set`);
    expect(markdown).toContain('The tests now catch a change from a + b to a - b at add 55:34.');
    expect(markdown).toContain('The new test passed but did not catch the change.');
    expect(markdown).toContain('2 survivors judged in total, including 1 covered by a test written for another survivor.');
    expect(facts.outcomes[0]?.rejections).toEqual([raw]);
  });

  it('compares measured scores only over identical scored mutant identities', () => {
    const file = 'src/add/index.ts';
    const before = new Map([[file, [{ identity: 'one', status: 'Survived' }, { identity: 'two', status: 'NoCoverage' }]]]);
    const after = new Map([[file, [{ identity: 'two', status: 'NoCoverage' }, { identity: 'one', status: 'Killed' }]]]);
    expect(compareReports([file], before, after)).toMatchObject({ before: { percent: 0 }, after: { percent: 50 } });
    expect(compareReports([file], before, new Map()).after).toBeNull();
  });
});
