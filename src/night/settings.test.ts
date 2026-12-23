import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ConfigError } from '../config.js';
import { collectEvidence } from '../reporter/facts.js';
import { runReporter } from '../reporter/index.js';
import { verifyLedger } from '../ledger.js';
import { createNightLog } from '../scout/log.js';
import { openScoutJournal } from '../journal.js';
import { loadNightSettings, parseNightSettings } from './settings.js';
import { diskSpaceProblem } from './services.js';
import { prepareNightFacts } from './time.js';

it('requires the trusted PATH Tirion and refuses rehearsal targets for GitHub delivery', () => {
  // Executable discovery returns real paths; macOS temp paths can pass through /var.
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'gs-night-settings-'));
  try {
    const repo = 'https://github.com/alice/example.git';
    const env = { GS_TARGET: 'demo', GS_SHIP: 'github', GS_SHIP_REPO: 'alice/example', GS_SONAR_PROJECT: 'demo', GS_GITHUB_TOKEN: 'fixture-token',
      GS_WRITER_PROFILE: 'test', GS_WRITER_MODEL: 'writer', GS_REVIEWER_PROFILE: 'test', GS_REVIEWER_MODEL: 'reviewer' };
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo, packageDir: '.', install: 'setup', addStryker: 'setup', testCommand: 'vitest run' }));
    const file = process.platform === 'win32' ? 'tirion.exe' : 'tirion';
    const trusted = join(cwd, file);
    const impostor = join(cwd, 'stand-in', file);
    mkdirSync(join(cwd, 'stand-in'));
    writeFileSync(trusted, '', { mode: 0o755 });
    writeFileSync(impostor, '', { mode: 0o755 });
    vi.stubEnv('PATH', cwd);
    expect(parseNightSettings({ ...env, GS_TIRION_BIN: trusted }, cwd)).toMatchObject({ rehearsal: false, hunt: { tirionBin: trusted } });
    expect(() => parseNightSettings({ ...env, GS_TIRION_BIN: impostor }, cwd)).toThrow('requires the real Tirion');
    expect(() => parseNightSettings({ ...env, GS_TARGET: 'rehearsal' }, cwd)).toThrow('Rehearsal targets cannot ship');
    expect(parseNightSettings({ ...env, GS_SHIP: 'local', GS_TIRION_BIN: impostor }, cwd).rehearsal).toBe(true);
  } finally { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); }
});

it('guards the official date-fns target for GitHub shipping', () => {
  const binDir = mkdtempSync(join(realpathSync(tmpdir()), 'gs-night-settings-'));
  try {
    writeFileSync(join(binDir, process.platform === 'win32' ? 'tirion.exe' : 'tirion'), '', { mode: 0o755 });
    vi.stubEnv('PATH', binDir);
    const settings = parseNightSettings({
      GS_TARGET: 'date-fns', GS_SHIP: 'github', GS_SHIP_REPO: 'vidit-16/date-fns',
      GS_GITHUB_TOKEN: 'fixture-token', GS_SONAR_PROJECT: 'fixture-project',
      GS_WRITER_PROFILE: 'test', GS_WRITER_MODEL: 'writer', GS_REVIEWER_PROFILE: 'test', GS_REVIEWER_MODEL: 'reviewer',
    }, join(import.meta.dirname, '..', '..'));
    expect(settings.target).toMatchObject({
      repo: 'https://github.com/vidit-16/date-fns.git', shipRepo: 'vidit-16/date-fns',
    });
  } finally { vi.unstubAllEnvs(); rmSync(binDir, { recursive: true, force: true }); }
});

it.each([
  'not a URL', 'http://discord.com/api/webhooks/123/fixture', 'https://discord.net/api/webhooks/123/fixture',
  'https://discord.com.example.org/api/webhooks/123/fixture', 'https://discord.com@other.example/api/webhooks/123/fixture',
  'https://discord.com/api/webhooks/123', 'https://discord.com/api/webhooks/123/fixture/extra',
  'https://discord.com/api/webhooks/123/fixture?redirect=other', 'https://discord.com/api/webhooks/123/fixture#other',
])('rejects a malformed Discord setting before loading other settings (%#)', (value) => {
  let failure: unknown;
  try { parseNightSettings({ GS_DISCORD_WEBHOOK: value }, '.'); }
  catch (error) { failure = error; }
  expect(failure).toMatchObject({ name: 'ConfigError', message: 'GS_DISCORD_WEBHOOK must be a Discord HTTPS webhook URL.' });
});

it.each([undefined, '0', '1', ' 1 '])('validates the closed PR retry setting (%s)', (value) => {
  const settings = parseNightSettings({ GS_TARGET: 'date-fns', GS_SHIP: 'local', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
    GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r', GS_RETRY_CLOSED_PRS: value }, join(import.meta.dirname, '..', '..'));
  expect(settings.retryClosedPRs).toBe(value?.trim() === '1');
});

it.each(['true', '2', '-1', '1.0'])('rejects an invalid closed PR retry setting (%#)', (value) => {
  expect(() => parseNightSettings({ GS_RETRY_CLOSED_PRS: value }, '.')).toThrow('GS_RETRY_CLOSED_PRS must be 0 or 1.');
});

const project = join(import.meta.dirname, '..', '..');
const models = { GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'writer', GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'reviewer' };

it.each(['GS_WRITER_FALLBACK', 'GS_REVIEWER_FALLBACK', 'GS_REPORT_MODEL', 'GS_MAX_SURVIVORS', 'GS_NIGHT_HOURS', 'GS_ROUND', 'GS_RETRY_CLOSED_PRS',
  'GS_DISCORD_WEBHOOK', 'GS_REPORT_EFFORT', 'GS_EFFORT', 'GS_BUG_EFFORT', 'GS_TARGET', 'GS_STATE_DIR', 'GS_TIRION_BIN', 'GS_TIRION_ENV', 'GS_EARLIER_STATES',
  'GS_SHIP', 'GS_SHIP_REPO', 'GS_SONAR_PROJECT', 'GS_GITHUB_TOKEN', 'GS_SONAR_TOKEN'])('treats an empty %s as not set', (name) => {
  const unset = parseNightSettings(models, project);
  for (const value of ['', '  ']) expect(parseNightSettings({ ...models, [name]: value }, project)).toEqual(unset);
});

it.each(['GS_WRITER_FALLBACK', 'GS_REVIEWER_FALLBACK', 'GS_REPORT_MODEL', 'GS_MAX_SURVIVORS', 'GS_NIGHT_HOURS', 'GS_ROUND'])('still refuses a wrong %s', (name) => {
  expect(() => parseNightSettings({ ...models, [name]: 'wrong' }, project)).toThrow(name);
});

it('still refuses a shift length without minutes', () => {
  expect(() => parseNightSettings(models, project, ['--for', 'm'])).toThrow('--for must be a positive number.');
});

it.each([
  ['GS_WRITER_FALLBACK', 'other/REVIEWER', 'GS_REVIEWER_MODEL'], ['GS_WRITER_FALLBACK', 'other/Writer', 'GS_WRITER_MODEL'],
  ['GS_REVIEWER_FALLBACK', 'other/WRITER', 'GS_WRITER_MODEL'], ['GS_REVIEWER_FALLBACK', 'other/Reviewer', 'GS_REVIEWER_MODEL'],
])('refuses %s set to %s', (name, value, taken) => {
  expect(() => parseNightSettings({ ...models, [name]: value }, project)).toThrow(new ConfigError(`${name} must differ from ${taken}.`));
  expect(parseNightSettings({ ...models, [name]: 'other/spare' }, project).plans[name === 'GS_WRITER_FALLBACK' ? 'writer' : 'reviewer'].fallback)
    .toEqual({ profile: 'other', model: 'spare' });
});

it('resolves earlier states in order and rejects invalid folders before startup', () => {
  const root = mkdtempSync(join(tmpdir(), 'gs-earlier-settings-'));
  const cwd = join(import.meta.dirname, '..', '..');
  const current = join(root, 'current');
  const nested = join(current, 'nested');
  const old = join(root, 'older');
  const recent = join(root, 'recent');
  const empty = join(root, 'empty');
  const env = { GS_STATE_DIR: current, GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w', GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r' };
  const parse = (list?: string) => parseNightSettings({ ...env, GS_EARLIER_STATES: list }, cwd).hunt.earlierStates;
  try {
    for (const dir of [current, nested, old, recent, empty]) mkdirSync(dir);
    for (const dir of [current, nested, old, recent]) writeFileSync(join(dir, 'proof-ledger.sqlite'), 'fixture');
    expect(parse()).toBeUndefined();
    expect(parse(` ${relative(cwd, old)} ${delimiter} ${recent} `)).toEqual([realpathSync(old), realpathSync(recent)]);
    for (const [list, reason] of [[join(root, 'absent'), 'not an accessible folder'], [empty, 'proof-ledger.sqlite'],
      [current, 'current state folder'], [nested, 'current state folder'], [`${old}${delimiter}${relative(cwd, old)}`, 'listed twice']] as const) {
      let failure: unknown;
      try { parse(list); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(ConfigError);
      expect((failure as ConfigError).message).toContain(reason);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('opts in to Discord only through the crew .env', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gs-discord-settings-'));
  const file = join(cwd, '.env');
  const webhook = 'https://discord.com/api/webhooks/123/fixture';
  const settings = { GS_TARGET: 'demo', GS_SHIP: 'local', GS_TIRION_BIN: 'tirion', GS_WRITER_PROFILE: 'p',
    GS_WRITER_MODEL: 'w', GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r' };
  try {
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    vi.stubEnv('GS_DISCORD_WEBHOOK', 'not the crew setting');
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    expect(loadNightSettings(cwd).discordWebhook).toBeUndefined();
    writeFileSync(file, `GS_DISCORD_WEBHOOK='${webhook}'\n`);
    expect(loadNightSettings(cwd).discordWebhook === webhook).toBe(true);
    writeFileSync(file, 'GS_DISCORD_WEBHOOK=not-a-webhook\n');
    expect(() => loadNightSettings(cwd)).toThrow(/^GS_DISCORD_WEBHOOK must be a Discord HTTPS webhook URL\.$/);
  } finally { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); }
});

it.each(['state', 'temp', 'project', null])('checks available disk blocks against the threshold (low: %s)', (low) => {
  const stat = vi.fn((dir: string) => ({ bsize: 4096, bavail: 524_288 - (dir === low ? 1 : 0) }));
  expect(diskSpaceProblem('project', 'state', 'temp', stat)).toBe(low ? `Night needs at least 2 GiB free at ${low}.` : null);
  const directories = ['state', 'temp', 'project'];
  expect(stat.mock.calls.flat()).toEqual(low ? directories.slice(0, directories.indexOf(low) + 1) : directories);
});

it('carries on when the free space of a folder cannot be read, and still checks the others', () => {
  const unreadable = () => { throw new Error('EIO: statfs'); };
  expect(diskSpaceProblem('project', 'state', 'temp', unreadable)).toBeNull();
  const low = (dir: string) => dir === 'project' ? { bsize: 4096, bavail: 1 } : unreadable();
  expect(diskSpaceProblem('project', 'state', 'temp', low)).toBe('Night needs at least 2 GiB free at project.');
});

it.each(['before', 'after'])('resumes %s report sealing without a model call or a second seal', async (cut) => {
  const cwd = mkdtempSync(join(tmpdir(), 'gs-report-restart-'));
  const shift = { date: '2026-07-11', start: Date.now(), deadline: Date.now() + 60_000, roundSize: 1, max: null };
  mkdirSync(join(cwd, 'targets'));
  writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
  const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
    GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r', GS_REPORT_MODEL: 'p/report' }, cwd);
  const runner = {
    capture: vi.fn(() => Promise.reject(new Error('unexpected report model call'))),
    run: vi.fn(() => Promise.reject(new Error('unexpected measurement'))),
  };
  const report = join(cwd, 'runs', `report-${shift.date}-demo`);
  const files = ['json', 'md', 'html'].map((ext) => `${report}.${ext}`);
  const open = () => openScoutJournal(settings.stateDir, 'night-phase:demo', shift.date);
  try {
    const first = await open();
    try {
      const run = first.run.bind(first);
      first.run = async (steps) => {
        if (cut === 'before' && steps.some(({ stepId }) => stepId === 'report-written')) throw new Error('report interrupted');
        const result = await run(steps);
        if (cut === 'after' && steps.some(({ stepId }) => stepId === 'report-sealed')) throw new Error('report interrupted');
        return result;
      };
      await expect(runReporter(cwd, settings, first, shift, runner)).rejects.toThrow('report interrupted');
      expect(await first.completedResult('report-publication')).toBeDefined();
    } finally { first.close(); }
    const anchor = verifyLedger(settings.stateDir);
    expect(anchor.count).toBe(cut === 'before' ? 0 : 1);
    expect(files.map((file) => existsSync(file))).toEqual(Array<boolean>(3).fill(cut === 'after'));
    const existing = cut === 'after' ? files.map((file) => {
      utimesSync(file, 1_600_000_000, 1_600_000_000);
      return { text: readFileSync(file, 'utf8'), modified: statSync(file).mtimeMs };
    }) : null;
    const resumed = await open();
    try { await runReporter(cwd, settings, resumed, shift, runner); }
    finally { resumed.close(); }
    expect(runner.capture).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
    expect(files.every((file) => readFileSync(file, 'utf8').length > 0)).toBe(true);
    expect(verifyLedger(settings.stateDir).count).toBe(1);
    const log = readFileSync(join(cwd, 'runs', `night-${shift.date}-demo.log`), 'utf8');
    expect(log.match(/Night over:/g)).toHaveLength(1);
    const closing = log.trimEnd().split('\n').at(-1) ?? '';
    expect(closing).toMatch(/Night over: report-2026-07-11-demo\.html written; exit status 0; shift \d{2}:\d{2}:\d{2}–\d{2}:\d{2}:\d{2} local \(\d+h \d+m \d+s\); 0 survivors judged, 0 mutants killed, 0 tests approved, 0 PRs\.$/);
    if (!existing) {
      const format = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      expect(closing.slice(0, 8) >= format.format(statSync(`${report}.html`).mtimeMs)).toBe(true);
    }
    if (existing) {
      expect(files.map((file) => ({ text: readFileSync(file, 'utf8'), modified: statSync(file).mtimeMs }))).toEqual(existing);
      expect(verifyLedger(settings.stateDir)).toEqual(anchor);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('labels the rehearsal log and passes the label to the existing report evidence', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gs-rehearsal-facts-'));
  const shift = { date: '2026-07-11', rehearsal: true, start: Date.now(), deadline: Date.now() + 60_000, roundSize: 1, max: null };
  const journal = await openScoutJournal(cwd, 'night-phase:demo', shift.date);
  try {
    await prepareNightFacts(cwd, 'demo', journal, shift);
    const log = createNightLog(cwd, shift.date, 'demo');
    expect(readFileSync(log.file, 'utf8').split('\n')[0]).toContain('Rehearsal');
    const evidence = await collectEvidence(cwd, 'demo', shift);
    expect(evidence.incidents).toContainEqual(expect.objectContaining({ text: 'Rehearsal — not an official run.' }));
  } finally { journal.close(); rmSync(cwd, { recursive: true, force: true }); }
});
