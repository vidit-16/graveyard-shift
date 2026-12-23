import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { journalRecords, openScoutJournal } from '../journal.js';
import { openProofLedger, recordShipment, verifyLedger } from '../ledger.js';
import { nightStep, runNight, type NightServices } from '../night/index.js';
import { chatgptSignOut } from '../night/login.test-support.js';
import { parseNightSettings } from '../night/settings.js';
import { settledStep } from '../night/settled.js';
import { nightDate, nightLabel } from '../scout/log.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import type { CaptureRunner } from '../scout/runner.js';
import { collectEvidence, suggestedFix, type Facts } from './facts.js';
import { runReporter } from './index.js';
import { discordMessage } from './discord.js';
import { compareReports } from './measure.js';
import { renderPage } from './page.js';
import { publicationRestarts, scoutPackage, withLineAges, withReceipts } from './publication.js';
import { clockFor, renderReport } from './render.js';
import { makeSnapshot } from './snapshot.js';

vi.mock('./snapshot.js', () => ({ makeSnapshot: vi.fn() }));

let cwd: string;
let discordTest: Promise<void> | undefined;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'gs-report-'));
  discordTest = undefined;
  vi.mocked(makeSnapshot).mockReset().mockResolvedValue({ attachments: [], warning: 'no browser found' });
});
afterEach(async () => {
  // Vitest does not cancel a timed-out test; let its journal and ledger finally blocks run first.
  await discordTest?.catch(() => {});
  rmSync(cwd, { recursive: true, force: true });
}, 60_000);

describe('morning report', () => {
  it('finishes a short fake night and seals all three reports without calling a model, including on replay', async () => {
    const start = new Date(2026, 6, 11, 20).getTime();
    let now = start;
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r', GS_REPORT_MODEL: 'p/report' }, cwd, ['--for', '20m']);
    const run = vi.fn(() => Promise.reject(new Error('No shipped PRs to measure')));
    const capture = vi.fn(() => Promise.reject(new Error('No model call expected')));
    const runner: CaptureRunner = { run, capture };
    const jobs: string[] = [];
    const privatePaths = [join(tmpdir(), 'scan-cache.txt'), join(homedir(), 'scan-settings.txt')];
    const services: NightServices = { now: () => now, sleep: (ms) => { now += ms; return Promise.resolve(); }, preflight: () => Promise.resolve(), checkLogins: () => Promise.resolve(),
      connected: () => Promise.resolve(true), progress: () => Promise.resolve(0), log: () => {}, heartbeat: () => Promise.resolve(() => Promise.resolve()),
      async execute(job) {
        jobs.push(job.phase);
        if (job.phase === 'reporter') {
          const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', job.shift.date);
          try {
            await nightStep(journal, 'time:one', () => ({ role: 'writer', keys: ['one'], elapsedMs: 60_000 }));
            await nightStep(journal, 'time:two', () => ({ role: 'writer', keys: ['one'], elapsedMs: 120_000 }));
            await nightStep(journal, 'time:three', () => ({ role: 'writer', keys: ['two'], elapsedMs: 60_000 }));
            const night = await openScoutJournal(settings.stateDir, 'night:demo', job.shift.date);
            try { await nightStep(night, 'restart:private-paths', () => `Restarted after reading ${privatePaths.join(' and ')}`); }
            finally { night.close(); }
            await runReporter(cwd, settings, journal, job.shift, runner);
          } finally { journal.close(); }
          const resumed = await openScoutJournal(settings.stateDir, 'night-phase:demo', job.shift.date);
          try { await runReporter(cwd, settings, resumed, job.shift, runner); }
          finally { resumed.close(); }
        }
        return job.phase === 'hunt' ? { started: 0, remaining: 0 } : {};
      } };
    await runNight({ ...settings, target: settings.name }, services);
    expect(jobs).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    expect(capture).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    const name = nightLabel('2026-07-11', 'demo');
    const text = readFileSync(join(cwd, 'runs', `report-${name}.md`), 'utf8');
    expect(text).toContain('No tests were shipped during this shift.');
    const facts = JSON.parse(readFileSync(join(cwd, 'runs', `report-${name}.json`), 'utf8')) as Facts;
    expect(facts.models).toEqual([]);
    expect(facts.measurement.after).toBeNull();
    expect(facts.averageRoleMinutes).toEqual({ writer: 2 });
    const path = join(cwd, 'runs', `report-${name}`);
    const html = readFileSync(`${path}.html`, 'utf8');
    const log = `night-${name}.log`;
    expect(html).toBe(renderPage(facts));
    for (const report of [text, html, JSON.stringify(facts)]) {
      expect(report).toContain('[OS temp]');
      expect(report).toContain('[home]');
      for (const privatePath of privatePaths) {
        expect(report).not.toContain(privatePath);
        expect(report).not.toContain(JSON.stringify(privatePath).slice(1, -1));
      }
    }
    expect(html).toContain('Per survivor: writer 2.0 min.');
    expect(facts.nightLogName).toBe(log);
    expect(html).toContain(`<a href="./${log}">`);
    const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const ledger = openProofLedger(settings.stateDir);
    try {
      expect(ledger.list().at(-1)?.decision.metadata).toMatchObject({
        reportHtml: hash(`${path}.html`), reportJson: hash(`${path}.json`), reportMarkdown: hash(`${path}.md`), nightLog: hash(join(cwd, 'runs', log)),
      });
    } finally { ledger.close?.(); }
    expect(verifyLedger(settings.stateDir).count).toBe(1);
  });

  type DiscordScenario = 'off' | 'success' | 'HTTP 404' | 'timed out' | 'request failed';
  const wakeUp = (scenario: DiscordScenario) => (discordTest = checkDiscordWakeUp(scenario));
  it.each(['off', 'success', 'HTTP 404'] as const)('handles an optional Discord wake-up (%s)', wakeUp);
  // The webhook timer is faked; journal replay can still exceed the default timeout on Windows.
  it.each(['timed out', 'request failed'] as const)('handles an optional Discord wake-up (%s)', wakeUp, 30_000);

  async function checkDiscordWakeUp(scenario: DiscordScenario) {
    const start = Date.now();
    const date = nightLabel(nightDate(start), 'demo');
    const webhook = `https://${scenario === 'success' ? 'discordapp.com' : 'discord.com'}/api/webhooks/123/fixture-token`;
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r', ...(scenario === 'off' ? {} : { GS_DISCORD_WEBHOOK: webhook }) }, cwd);
    const report = join(cwd, 'runs', `report-${date}`);
    const log = join(cwd, 'runs', `night-${date}.log`);
    const runner: CaptureRunner = { run: () => Promise.reject(new Error('Unexpected command')), capture: () => Promise.reject(new Error('Unexpected model call')) };
    let onStarted = () => {};
    const started = new Promise<void>((resolve) => { onStarted = resolve; });
    let publishedAtSend = false;
    vi.mocked(makeSnapshot).mockImplementation(() => {
      const ledger = openProofLedger(settings.stateDir);
      try {
        expect(ledger.list().at(-1)?.decision.metadata?.reportHtml).toBe(createHash('sha256').update(readFileSync(`${report}.html`)).digest('hex'));
        expect(ledger.list().at(-1)?.decision.metadata?.nightLog).toBe(createHash('sha256').update(readFileSync(log)).digest('hex'));
        return Promise.resolve({ attachments: [], warning: 'no browser found' });
      } finally { ledger.close?.(); }
    });
    const fetcher = vi.fn((_url: Parameters<typeof fetch>[0], request?: RequestInit): Promise<Response> => {
      publishedAtSend = ['json', 'md', 'html'].every((ext) => existsSync(`${report}.${ext}`)) &&
        readFileSync(log, 'utf8').trimEnd().split('\n').at(-1)?.includes('Night over:') === true;
      onStarted();
      if (scenario === 'timed out') return new Promise((_resolve, reject) => {
        request?.signal?.addEventListener('abort', () => { reject(new Error(webhook)); }, { once: true });
      });
      if (scenario === 'request failed') return Promise.reject(new Error(`Network error at ${webhook}`));
      return Promise.resolve(new Response(null, { status: scenario === 'HTTP 404' ? 404 : 204 }));
    });
    const services: NightServices = { now: () => start, sleep: () => Promise.resolve(), preflight: () => Promise.resolve(),
      checkLogins: () => Promise.resolve(), connected: () => Promise.resolve(true), progress: () => Promise.resolve(0),
      log: () => {}, heartbeat: () => Promise.resolve(() => Promise.resolve()),
      async execute({ phase, shift }) {
        if (phase === 'reporter') {
          const open = () => openScoutJournal(settings.stateDir, 'night-phase:demo', shift.date);
          const first = await open();
          try {
            if (scenario === 'success') {
              const run = first.run.bind(first);
              first.run = (steps) => steps.some(({ stepId }) => stepId === 'report-sealed')
                ? Promise.reject(new Error('interrupted before report receipt')) : run(steps);
              await expect(runReporter(cwd, settings, first, shift, runner, fetcher)).rejects.toThrow('interrupted before report receipt');
              expect(await first.completedResult('discord-sent')).toBe(true);
            } else await runReporter(cwd, settings, first, shift, runner, fetcher);
          } finally { first.close(); }
          const resumed = await open();
          try { await runReporter(cwd, settings, resumed, shift, runner, fetcher); }
          finally { resumed.close(); }
        }
        return phase === 'hunt' ? { remaining: 0 } : {};
      },
    };
    if (scenario === 'timed out') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const night = runNight({ ...settings, target: settings.name }, services);
      let abortedBefore: boolean | undefined;
      let abortedAtDeadline: boolean | undefined;
      if (scenario === 'timed out') {
        await Promise.race([started, night]);
        const signal = fetcher.mock.calls[0]?.[1]?.signal;
        await vi.advanceTimersByTimeAsync(9_999);
        abortedBefore = signal?.aborted;
        await vi.advanceTimersByTimeAsync(1);
        abortedAtDeadline = signal?.aborted;
      }
      await expect(night).resolves.toBe('finished');
      if (scenario === 'timed out') {
        expect(abortedBefore).toBe(false);
        expect(abortedAtDeadline).toBe(true);
      }
    } finally { vi.useRealTimers(); }
    expect(fetcher).toHaveBeenCalledTimes(scenario === 'off' ? 0 : 1);
    expect(makeSnapshot).toHaveBeenCalledTimes(scenario === 'off' ? 0 : 1);
    if (scenario !== 'off') expect(publishedAtSend).toBe(true);
    const logText = readFileSync(log, 'utf8');
    expect(logText.match(/Discord attachments incomplete: no browser found/g) ?? []).toHaveLength(scenario === 'off' ? 0 : 1);
    expect(logText.trimEnd().split('\n').at(-1)).toContain('exit status 0');
    if (scenario === 'success' || scenario === 'off') expect(logText).not.toContain('Discord message not sent:');
    else {
      expect(logText.match(/Discord message not sent:/g)).toHaveLength(1);
      expect(logText).toContain(`Discord message not sent: ${scenario}`);
    }
    const reportTexts = ['json', 'md', 'html'].map((ext) => readFileSync(`${report}.${ext}`, 'utf8'));
    const state = JSON.stringify(await journalRecords(settings.stateDir, 'night-phase:demo', nightDate(start)));
    expect(state.includes(webhook)).toBe(false);
    const ledger = openProofLedger(settings.stateDir);
    try {
      const receipt = ledger.list().at(-1)?.decision.metadata;
      expect(receipt).toMatchObject({ nightLog: createHash('sha256').update(logText).digest('hex') });
      expect([...reportTexts, logText, JSON.stringify(receipt)].some((text) => text.includes(webhook))).toBe(false);
    } finally { ledger.close?.(); }
    if (scenario === 'success') {
      const [url, request] = fetcher.mock.calls[0] ?? [];
      expect(url === `${webhook}?wait=true`).toBe(true);
      expect(request).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' } });
      const payload: unknown = JSON.parse(typeof request?.body === 'string' ? request.body : 'null');
      const facts = JSON.parse(reportTexts[0] ?? '') as Facts;
      expect(payload).toEqual({ content: discordMessage('demo', facts, `${report}.html`)([]), allowed_mentions: { parse: [] } });
    }
  }

  it('builds four Discord lines from the same totals and actions as the report', () => {
    const facts = JSON.parse(readFileSync(new URL('./test/good.json', import.meta.url), 'utf8')) as Facts;
    const start = Date.UTC(2026, 11, 20, 23, 1);
    const item = facts.shipping[0];
    if (!item) throw new Error('Expected a shipped PR in the report fixture');
    const report: Facts = { ...facts, timeZone: 'UTC', shift: { ...facts.shift, date: '2026-12-20', start }, finished: Date.UTC(2026, 11, 21, 7, 12),
      counts: { ...facts.counts, killed: 53, approvedTests: 23, prs: 23 },
      outcomes: facts.outcomes.slice(0, 2).map((outcome) => ({ ...outcome, verdict: 'needs-maintainer' })),
      shipping: [{ ...item, pr: { ...item.pr, number: 1 }, pending: false, gate: 'passed' }, { ...item, pending: true }] };
    const file = '/crew/runs/report-2026-12-20.html';
    const content = discordMessage('date-fns', { ...report, pushRemote: 'file:///crew/local.git' }, file)([]);
    expect(content.split('\n')).toEqual([
      'Graveyard Shift — date-fns, 23:01–07:12 (8h 11m)',
      '53 mutants killed, 23 tests approved, 23 PRs opened',
      'Needs you: check 2 bugs, review 1 PR',
      'Full report: report-2026-12-20.html, on the computer that ran the crew',
    ]);
    const remote = { ...report, pushRemote: 'https://github.com/example/fork.git' };
    expect(discordMessage('date-fns', remote, file)([]).split('\n')).toEqual([...content.split('\n'),
      'PRs: https://github.com/example/fork/pulls?q=is%3Apr+is%3Aopen+head%3Agraveyard-shift%2F2026-12-20']);
    expect(discordMessage('date-fns', { ...remote, shipping: [], counts: { ...remote.counts, prs: 0 } }, file)([])).not.toContain('PRs:');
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
      expect(text).toContain(`example 1:2 (${key}): unfinished: timed out`);
      expect(text).toContain('night restarted at 03:03:45');
      const incidents = text.split('## What went wrong')[1]?.split('## Time and proof')[0];
      expect(incidents?.trim().split('\n').map((item) => item.replace(/^- \d{2}:\d{2} — /, '- '))).toEqual([
        "- 13:25 to 14:02 (36 min): the reviewer could not run: Claude Code isn't signed in (3 tries).",
        '- 14:40 to 15:55 (1 hour 15 min): the reviewer could not run: Unavailable; Rate limited (3 tries).',
        `- example 1:2 (${key}): unfinished: timed out`,
        '- night restarted at 03:03:45',
      ]);
      expect(text).toContain('p/r: 1 call, 1 hour 15 min');
      expect(text).not.toMatch(/\d+ (?:ms|s)\b/);
      expect(capture).not.toHaveBeenCalled();
    } finally { journal.close(); night.close(); }
  });

  it.each(['signed out', 'chatgpt', 'recovered', 'usage limit', 'outage'] as const)('reports account attention for %s', async (mode) => {
    const time = (minute: number) => new Date(2026, 6, 11, 22, minute).getTime();
    const shift = { date: '2026-07-11', start: time(30), deadline: time(55), roundSize: 2, max: null };
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'claude-plan', GS_REVIEWER_MODEL: 'r' }, cwd);
    const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', shift.date);
    try {
      const key = 'src/example/index.ts:1:2';
      const profile = mode === 'chatgpt' ? 'chatgpt' : 'claude-plan';
      const reason = mode === 'chatgpt' ? chatgptSignOut : mode === 'usage limit' ? 'usage limit reached' : mode === 'outage' ? 'HTTP 503' : "Claude Code isn't signed in · sign in with `claude auth login`";
      const call = { role: 'reviewer', profile, model: 'r', started: time(39), elapsed: 0, status: 'provider',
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
          gate: 'failed', head: '', sha: null, base: null, pending: false, survivors: [], dropped: [] }] });
        const needs = shipped.split('## Needs you')[1]?.split('## Holes closed')[0]?.trim();
        expect(needs).toMatch(/^- Sign in to Claude: run `claude auth login` — about 1 minute\. Signed out since 22:39; 1 tested survivor is waiting for review\./);
        expect(shipped.indexOf('## Needs you')).toBeLessThan(shipped.indexOf('## Bug claims and receipts'));
      } else if (mode === 'chatgpt') {
        expect(facts.accountIssues).toMatchObject([{ service: 'ChatGPT', account: 'chatgpt', start: time(39), end: null, reviews: [{ key, kind: 'test' }] }]);
        expect(facts.pauses).toEqual([]);
        const html = readFileSync(`${path}.html`, 'utf8');
        expect(html).toContain('<h2>Needs you</h2><ol><li>Sign in to ChatGPT: run <code>tirion auth login chatgpt</code> — about 1 minute.</li>');
        expect(html).toContain('<small>Signed out since 22:39; 1 tested survivor is waiting for review.');
        expect(text).toContain('Sign in to ChatGPT: run `tirion auth login chatgpt` — about 1 minute. Signed out since 22:39; 1 tested survivor is waiting for review.');
        expect([text, html, JSON.stringify(facts)].join('\n')).not.toMatch(/TIRION_CREDENTIAL|Long wait|The crew had to wait/);
        expect(facts.calls).toContainEqual(expect.objectContaining({ reason: 'No ChatGPT sign-in at <sign-in file> · sign in again' }));
      } else {
        expect(text).toContain('## Needs you\n\n- 1 survivor was unfinished when the shift ended; the next shift picks them up.');
        if (mode === 'recovered') {
          expect(text.split('## What went wrong')[1]).toContain('Claude was signed out from 22:39 to 22:49.');
          expect(facts.accountIssues).toMatchObject([{ start: time(39), end: time(49) }]);
        } else expect(facts.accountIssues).toEqual([]);
      }
    } finally { journal.close(); }
  });

  it('counts unreached survivors separately and finds verified work even if the reviewer never started', async () => {
    const state = join(cwd, 'state');
    const start = Date.now() - 1000;
    const shift = { date: 'fixture', start, deadline: start + 60_000, roundSize: 12, max: null };
    const child = await openScoutJournal(state, 'night-phase:demo', shift.date);
    const scout = await openScoutJournal(state, 'scout:demo', 'base');
    const hunt = await openScoutJournal(state, 'hunt:demo', 'base');
    try {
      const items: Survivor[] = ['add', 'set', 'parse', 'compareAsc'].map((name) => ({ file: `src/${name}/index.ts`, line: 1, column: 1,
        endLine: 1, endColumn: 2, mutatorName: 'ArithmeticOperator', replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived' }));
      const [tested, claimed] = items.map(survivorKey);
      if (!tested || !claimed) throw new Error('Missing review fixtures');
      const ranked = items.at(-1);
      if (!ranked) throw new Error('Missing ranked fixture');
      await nightStep(scout, 'batch:one', () => items);
      writeFileSync(join(state, 'analysis.json'), JSON.stringify({ target: 'demo', sha: 'base', source: 'sonar-and-churn', survivors: { [survivorKey(ranked)]: 10 } }));
      await nightStep(child, 'scout', () => ({ sha: 'base', batchIds: ['batch:one'] }));
      for (const key of [tested, claimed]) await nightStep(child, `hunt:1:admitted:${key}`, () => true);
      await nightStep(child, 'call:health', () => ({ role: 'health', profile: 'claude-plan', model: 'r', started: start, elapsed: 0,
        status: 'provider', reason: "Claude Code isn't signed in.", tokens: null, blockedUntil: null }));
      await nightStep(hunt, `attempt:1:${tested}:prompt`, () => ({ readyAt: start, attempt: { number: 1, verification: { verdict: 'accepted' } }, diff: 'patch' }));
      await nightStep(hunt, `attempt:1:${claimed}:prompt`, () => ({ readyAt: start, attempt: { number: 1, verification: null }, diff: null }));
      const evidence = await collectEvidence(state, 'demo', shift, ['claude-plan']);
      expect(evidence.counts).toMatchObject({ started: 2, unfinished: 2, neverReached: 2 });
      expect(evidence.next).toEqual({ file: ranked.file, rankedBy: 'SonarQube and Git churn' });
      writeFileSync(join(state, 'analysis.json'), JSON.stringify({ target: 'demo', sha: 'base', source: 'churn-and-mutation', survivors: {},
        note: 'Could not reach SonarQube or read its metrics; ranked using Git churn and mutation kind only. Git churn unavailable; churn contributed no points.' }));
      const fallback = await collectEvidence(state, 'demo', shift);
      expect(fallback.rankingOffReason).toBe('Could not reach SonarQube or read its metrics');
      expect(fallback.next?.rankedBy).toBe('Git churn and mutation kind');
      expect(evidence.accountIssues[0]?.reviews).toEqual(expect.arrayContaining([{ key: tested, kind: 'test' }, { key: claimed, kind: 'claim' }]));
      const facts: Facts = { ...evidence, finished: shift.deadline, ledger: { count: 0, latestHash: null }, measurement: { files: [], before: null, after: null, error: null } };
      expect(renderPage(facts)).toContain('1 tested survivor is waiting for review; 1 checked claim is waiting for review');
      expect(renderReport(facts)).toContain(`Signed out since ${clockFor(facts).format(start)}`);
    } finally { child.close(); scout.close(); hunt.close(); }
  });

  it('uses the recorded first rejection time only in the live HTML report', async () => {
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r' }, cwd);
    const start = Date.now() - 1000;
    const shift = { date: nightDate(start), start, deadline: start + 60_000, roundSize: 3, max: null };
    const key = 'src/example/index.ts:17:3';
    const decision = { decision: 'reject', reason: 'The assertion missed the point.' };
    const approval = { decision: 'approve', reason: 'The test checks the result.' };
    const hunt = await openScoutJournal(settings.stateDir, 'hunt:demo', 'base');
    try {
      await nightStep(hunt, `review:1:reviewer:1:${key}:prompt`, () => ({ decision }));
      await nightStep(hunt, `${key}:prompt`, () => ({ key, sha: 'base', promptHash: 'prompt', verdict: 'approved', review: approval,
        attempts: [{ number: 1, review: decision, verification: { verdict: 'accepted' } },
          { number: 3, review: approval, verification: { verdict: 'accepted', addedTests: 1 } }] }));
    } finally { hunt.close(); }
    const child = await openScoutJournal(settings.stateDir, 'night-phase:demo', shift.date);
    const runner: CaptureRunner = { run: () => Promise.reject(new Error('Unexpected command')), capture: () => Promise.reject(new Error('Unexpected model call')) };
    try { await runReporter(cwd, settings, child, shift, runner); }
    finally { child.close(); }
    const report = join(cwd, 'runs', `report-${nightLabel(shift.date, 'demo')}`);
    expect(readFileSync(`${report}.html`, 'utf8')).toMatch(/<p class="best-moment">At \d\d:\d\d the Reviewer turned down a test for example\./);
    expect(readFileSync(`${report}.json`, 'utf8')).not.toContain('firstRejectionTimes');
    expect(readFileSync(`${report}.md`, 'utf8')).not.toContain('the Reviewer turned down');
  });

  it('counts closed PR exclusions separately in Markdown and JSON without changing legacy reports', async () => {
    const start = Date.now() - 1000;
    const shift = { date: nightDate(start), start, deadline: start + 60_000, roundSize: 8, max: null };
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r' }, cwd);
    const { stateDir } = settings;
    const child = await openScoutJournal(stateDir, 'night-phase:demo', shift.date);
    const scout = await openScoutJournal(stateDir, 'scout:demo', 'base');
    try {
      const items: Survivor[] = ['open', 'merged', 'closedA', 'closedB', 'unknown', 'unreached', 'settledA', 'settledB'].map((name) => ({
        file: `src/${name}/index.ts`, line: 1, column: 1, endLine: 1, endColumn: 2, mutatorName: 'ArithmeticOperator',
        replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived',
      }));
      const [open, merged, closedA, closedB, unknown, unreached, settledA, settledB] = items.map(survivorKey);
      if (!open || !merged || !closedA || !closedB || !unknown || !unreached || !settledA || !settledB) throw new Error('Missing coverage fixtures');
      await nightStep(scout, 'batch:one', () => items);
      await nightStep(child, 'scout', () => ({ sha: 'base', batchIds: ['batch:one'] }));
      const legacy = { open: [open], merged: [merged], closed: ['https://github.com/owner/fork/pull/1'], unknown: [unknown] };
      await nightStep(child, 'prior-coverage', () => legacy);
      const old = await collectEvidence(stateDir, 'demo', shift);
      expect(old.counts).toMatchObject({ coveredByPriorPR: 2, neverReached: 5 });
      expect(old.counts).not.toHaveProperty('leftAloneByClosedPR');
      const oldFacts: Facts = { ...old, finished: shift.deadline, ledger: { count: 0, latestHash: null }, measurement: { files: [], before: null, after: null, error: null } };
      expect(renderReport(oldFacts)).not.toContain('left alone because you closed');

      await nightStep(child, 'prior-coverage-v2', () => ({ ...legacy, closed: [], closedSurvivors: [closedA, closedB, closedA, open, unknown, 'not-in-scan'] }));
      writeFileSync(join(stateDir, 'analysis.json'), JSON.stringify({ target: 'demo', sha: 'base', source: 'churn-and-mutation', survivors: { [settledA]: 100 } }));
      const legacyEvidence = await collectEvidence(stateDir, 'demo', shift);
      const legacyFacts = { ...oldFacts, ...legacyEvidence };
      expect(legacyEvidence.counts).not.toHaveProperty('settledEarlier');
      expect(legacyEvidence.counts).not.toHaveProperty('settledEarlierByVerdict');
      expect(legacyEvidence.next?.file).toBe('src/settledA/index.ts');
      expect(renderReport(legacyFacts)).toContain('2 survivors left alone because you closed their pull requests.');
      expect(renderReport(legacyFacts)).not.toContain('earlier night had already settled');
      expect(renderPage(legacyFacts)).not.toMatch(/earlier night had already settled|left alone because you closed/);
      await nightStep(child, settledStep, () => ({ skipped: [
        { key: settledA, verdict: 'equivalent' }, { key: settledB, verdict: 'disputed' },
        { key: closedA, verdict: 'equivalent' }, { key: open, verdict: 'equivalent' }, { key: unknown, verdict: 'equivalent' },
      ], changed: [unreached] }));
      const runner: CaptureRunner = { run: () => Promise.reject(new Error('Unexpected command')), capture: () => Promise.reject(new Error('Unexpected model call')) };
      await runReporter(cwd, settings, child, shift, runner);
      const path = join(cwd, 'runs', `report-${nightLabel(shift.date, 'demo')}`);
      const facts = JSON.parse(readFileSync(`${path}.json`, 'utf8')) as Facts;
      expect(facts.counts).toMatchObject({ coveredByPriorPR: 2, leftAloneByClosedPR: 2, neverReached: 1, started: 0, judged: 0, killed: 0,
        settledEarlier: 2, settledEarlierByVerdict: { equivalent: 1, disputed: 1 } });
      expect(facts.outcomes).toEqual([]);
      expect(facts.outstanding).toEqual([unreached]);
      expect(facts.next?.file).toBe('src/unreached/index.ts');
      const markdown = readFileSync(`${path}.md`, 'utf8');
      expect(markdown).toContain('2 survivors already covered by an open PR');
      const closed = '2 survivors left alone because you closed their pull requests.';
      const settled = '2 survivors skipped because the earlier night had already settled them (1 equivalent, 1 disputed).';
      expect(markdown).toContain(`${closed}\n\n${settled}`);
      expect(readFileSync(`${path}.html`, 'utf8')).toContain(`${closed}</td></tr>\n<tr><th scope="row">Settled earlier</th><td>${settled}`);
    } finally { child.close(); scout.close(); }
  }, 30_000);

  it('keeps shipment proof and reads the age of the recorded line at the scanned commit', async () => {
    const state = join(cwd, 'state');
    const shift = { date: 'fixture', start: Date.now() - 1000, deadline: Date.now() + 60_000, roundSize: 3, max: null };
    const base = 'a'.repeat(40);
    const sha = 'b'.repeat(40);
    const file = 'src/example/index.ts';
    const item: Survivor = { file, line: 17, column: 3, endLine: 17, endColumn: 4,
      mutatorName: 'ArithmeticOperator', replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived' };
    const key = survivorKey(item);
    const pr = { number: 3, url: 'https://example.test/pull/3' };
    const shipment = { file, head: 'tests-example', sha, pr, gate: 'passed' as const, survivors: [key], dropped: [] };
    const child = await openScoutJournal(state, 'night-phase:demo', shift.date);
    const scout = await openScoutJournal(state, 'scout:demo', base);
    const ship = await openScoutJournal(state, 'ship:demo', 'batch');
    try {
      await nightStep(child, 'scout', () => ({ sha: base, batchIds: ['batch:one'] }));
      await nightStep(scout, 'batch:one', () => [item]);
      await nightStep(ship, 'plan', () => ({ sha: base }));
      await nightStep(ship, `combined:${file}`, () => ({ patch: '@@ -3,0 +4,3 @@\n+it("Subtract instead of adding when requested", () => {\n+  assert();\n+});' }));
      await nightStep(ship, `verified:${file}`, () => ({ sha, addedTests: 1, addedLines: 3 }));
      await nightStep(ship, `pr-opened:${file}`, () => ({ pr }));
      await nightStep(ship, `shipment:${file}`, () => shipment);
      const failedFile = 'src/other/index.ts';
      await nightStep(ship, `delivery-head:${failedFile}`, () => 'tests-other');
      await nightStep(ship, `verified:${failedFile}`, () => ({ sha }));
      await nightStep(ship, `pushed:${failedFile}`, () => 'Remote Git push failed.');
      await nightStep(child, `hunt:1:admitted:${key}`, () => true);
      const reason = 'Permission denied for glob **/package.json';
      await nightStep(child, `hunt:1:survivor-result:${key}`, () => ({ index: 0, key, kind: 'permission-requeued', role: 'reviewer', reason }));
      const beforeRetry = await collectEvidence(state, 'demo', shift);
      expect(beforeRetry.leftUnfinished[0]?.reason).toBe(`${reason}; the shift ended before the queued retry finished`);
      await nightStep(child, `hunt:2:admitted:${key}`, () => true);
      await nightStep(child, `hunt:2:survivor-result:${key}`, () => ({ index: 1, key, kind: 'permission', role: 'reviewer', reason }));
      const evidence = await collectEvidence(state, 'demo', shift);
      expect(evidence.incidents.map(({ text }) => text)).toEqual([
        `Put example 17:3 back in the queue once after a permission stop in reviewer: ${reason}.`,
        'Tried example 17:3 again after the permission stop.',
        `Left example 17:3 unfinished after a permission stop in reviewer: ${reason}.`,
      ]);
      expect(evidence.leftUnfinished[0]?.reason).toBe(reason);
      expect(evidence.holes).toEqual([{ key, base, file, line: 17, column: 3, endLine: 17, endColumn: 4,
        label: 'example 17:3', original: 'a + b', mutation: 'a - b', replacement: '-', mutator: 'ArithmeticOperator',
        testTitle: 'Subtract instead of adding when requested' }]);
      expect(evidence.shipping[0]?.detail.tests).toEqual([{ title: 'Subtract instead of adding when requested', survivors: [key] }]);
      expect(evidence.pushFailures).toEqual([{ file: failedFile, head: 'tests-other', sha, reason: 'Remote Git push failed.' }]);
      const run = vi.fn<CaptureRunner['run']>().mockResolvedValueOnce('committer-time 1577835000\ncommitter-tz +0530\n')
        .mockRejectedValueOnce(new Error('No blame for this line'));
      const checkout = scoutPackage(state, 'demo', 'packages/example');
      const [hole] = evidence.holes;
      if (!hole) throw new Error('Missing shipped hole');
      const holes = await withLineAges([hole, { ...hole, key: 'other', line: 18 }], checkout, { run });
      expect(run).toHaveBeenNthCalledWith(1, { command: 'git', args: ['blame', '--porcelain', '-L', '17,17', base, '--', file], cwd: checkout });
      expect(holes[0]?.year).toBe(2020);
      expect(holes[1]).not.toHaveProperty('year');
      const ledger = openProofLedger(state);
      let receipt: string | undefined;
      try {
        recordShipment(ledger, 'demo', 'github:owner/example', shipment);
        receipt = ledger.list()[0]?.decision.id;
      } finally { ledger.close?.(); }
      expect(receipt).toBeTruthy();
      const facts: Facts = { ...evidence, holes, finished: shift.deadline, ledger: verifyLedger(state), measurement: { files: [], before: null, after: null, error: null } };
      expect(withReceipts(facts, state)[0]?.receiptId).toBe(receipt);
      expect(withReceipts({ ...facts, shipping: [{ ...shipment, sha: base, base, pending: false }] }, state)[0]).not.toHaveProperty('receiptId');
    } finally { child.close(); scout.close(); ship.close(); }
  });

  it('skips malformed log rows and reads a restart with a long column separator', () => {
    const start = Date.UTC(2026, 0, 1);
    const padding = ' '.repeat(100_000);
    const log = ['Graveyard Shift (UTC+00:00)', `00:05:00 system${padding}night restarted at\r invalid`,
      `00:10:00 system${padding}night restarted at midnight`, '00:10:01 system picked up again, 2 finished steps kept'].join('\n');
    expect(publicationRestarts(start, log)).toEqual([{ time: start + 600_000,
      text: 'Restarted after the process was stopped; 2 finished steps kept, nothing redone among those steps.' }]);
  });

  it('uses the replay count from the same restart across midnight', () => {
    const facts = JSON.parse(readFileSync(new URL('./test/rough.json', import.meta.url), 'utf8')) as Facts;
    const restarts = publicationRestarts(facts.shift.start, [
      'Graveyard Shift — night of 2026-01-02 (UTC+05:30)',
      '00:45:00  scout     Scout scan finished.',
      '00:50:00  system    network unavailable; waiting',
      '01:15:00  verifier  add 32:8 -> accepted (41s)',
      '02:10:00  verifier  sub 22:8 -> accepted (21s)',
      '03:48:00  system    night restarted at 2026-01-01T22:18:00.000Z',
      '03:48:11  system    picked up again, 0 finished steps kept',
      '03:49:00  system    picked up again, 21 finished steps kept',
      '04:30:00  system    paused: reviewer provider failed (unavailable); next try in 30 min',
      '09:00:00  shipper   sub -> PR #2 opened, SonarQube failed',
      '09:10:00  shipper   isBefore -> PR #3 opened, SonarQube passed',
    ].join('\n'));
    expect(restarts).toEqual([{ time: 1767305880000, text: 'Restarted after the process was stopped; 21 finished steps kept, nothing redone among those steps.' }]);
    expect(suggestedFix('Example:\n```js\nSuggested fix: example code\n```\nSuggested fix: Use the original date class.')).toBe('Use the original date class.');
    expect(suggestedFix('A difference without a proposed fix.')).toBeNull();
  });

  it('includes shipper token refusals, not a retryable GitHub rate limit', async () => {
    const state = join(cwd, 'state');
    const shift = { date: 'demo', start: Date.now() - 1000, deadline: Date.now() + 60_000, roundSize: 2, max: null };
    const journal = await openScoutJournal(state, 'ship:demo', 'demo');
    try {
      await nightStep(journal, 'delivery-head:src/a/index.ts', () => 'graveyard-shift/demo/a');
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
      expect(facts.pushFailures).toEqual([{ file: 'src/a/index.ts', head: 'graveyard-shift/demo/a', reason: failures[0][1] }]);
    } finally { journal.close(); }
  });

  it('uses factual Markdown summaries and preserves raw verification evidence', () => {
    const raw = 'Attempt 1: mutant: Exact mutant at 55:34–55:36 was Survived.';
    const facts = {
      target: 'demo', counts: { started: 1, finished: 1, unfinished: 0, judged: 2, prs: 2 },
      shipping: ['set', 'add'].map((name) => ({ file: `src/${name}/index.ts`, pr: { url: `file:///example/${name}`, number: null }, gate: 'not-run', survivors: [name], dropped: [] })),
      holes: ['set', 'add'].map((name) => ({ key: name, label: `${name} 55:34`, original: 'a + b', mutation: 'a - b' })),
      outcomes: [{ verdict: 'covered', label: 'set 55:34', rejections: [raw] }],
      shift: { start: 0 }, finished: 0, ledger: { count: 0 }, measurement: { files: [] },
      failedShipments: [], outstanding: [], pauses: [], waits: [], leftUnfinished: [], incidents: [], models: [], accountIssues: [],
    } as unknown as Facts;
    const markdown = renderReport(facts);
    expect(renderReport({ ...facts, counts: { ...facts.counts, approvedTests: 1, approvals: 1, prs: 1, judged: 1 } }))
      .toContain('1 test approved in 1 proposal; 1 PR opened.');
    expect(markdown).toContain('A shipped test catches this change in set; the test name was not recorded. file:///example/set');
    expect(markdown).toContain('A shipped test catches this change in add; the test name was not recorded.');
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
