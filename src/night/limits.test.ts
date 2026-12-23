import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { journalRecords, openScoutJournal } from '../journal.js';
import type { CaptureRunner } from '../scout/runner.js';
import { callTirion, folderReminder, ModelInterruption, parseTirionResult, redactSignInFile, safeModelError, type TirionRun } from '../tirion.js';
import { claimDeadlineReview, nightStep } from './index.js';
import { chatgptSignOut } from './login.test-support.js';
import { humanFix } from './attention.js';
import { runReporter } from '../reporter/index.js';
import { parseNightSettings } from './settings.js';
import { parseModel, pauseHistory, planCalls, type Pause, type PlanModels, type PlanServices, type ProviderError, type ModelCall } from './limits.js';

const model = (name: string) => ({ profile: 'plan', model: name });
const envelope = (status: string, error?: string) => JSON.stringify({ outcome: { status }, error });
const good = JSON.stringify({ outcome: { status: 'completed' }, final_text: 'ok' });
const result = (stdout: string, code = 0, stderr = '') => ({ stdout, code, stderr, signal: null });
const min = 60_000;

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'gs-provider-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });

function setup(fallback?: string, start = 1000) {
  let now = start;
  const waits: number[] = [];
  const logs: string[] = [];
  const pauses: Pause[] = [];
  const raw: ProviderError[] = [];
  const models: PlanModels = { writer: { primary: model('writer'), ...(fallback ? { fallback: model(fallback) } : {}) },
    reviewer: { primary: model('reviewer') } };
  const health = vi.fn<(selected: ReturnType<typeof model>) => Promise<TirionRun>>(() => Promise.resolve(parseTirionResult(good)));
  const services: PlanServices = { now: () => now, deadline: Infinity, sleep: (ms) => { waits.push(ms); now += ms; return Promise.resolve(); },
    connected: () => Promise.resolve(true), waitForNetwork: () => Promise.resolve(true),
    health, record: () => Promise.resolve(), raw: (error) => { raw.push(error); },
    pause: (state, message) => { pauses.push(state); logs.push(message); return Promise.resolve(); } };
  const capture = vi.fn<CaptureRunner['capture']>(() => Promise.resolve(result(good)));
  const invoke = (selected: ReturnType<typeof model>) => callTirion({ capture }, 'fake-tirion', 'writer', selected, 'medium', cwd, join(cwd, 'attempt'), 'same call');
  return { services, models, capture, health, invoke, waits, logs, pauses, raw };
}

describe('provider pauses', () => {
  it('parses model settings and distinguishes a usage limit from a model-request cap', () => {
    const reset = '2026-07-11T22:00:00Z';
    const reply = parseTirionResult(JSON.stringify({ outcome: { status: 'incomplete', reason: 'usage_limit' }, usage_limit: { reset_at: reset } }));
    expect(reply.usageLimit?.resetAt).toBe(Date.parse(reset));
    expect(reply.limit).toBeNull();
    expect(parseModel('profile/provider/model', 'TEST')).toEqual({ profile: 'profile', model: 'provider/model' });
    expect(() => parseModel('wrong', 'TEST')).toThrow('profile/model');
  });

  const now = new Date(2026, 11, 23, 7, 30).getTime();
  const day = 24 * 60 * min;
  it.each([
    ['resets in 3d 20h (2026-12-27 03:35)', new Date(2026, 11, 27, 3, 35).getTime()],
    ['resets in 3d 20h', now + 3 * day + 20 * 60 * min], ['resets in 2h 5m.', now + 125 * min], ['resets in 45m', now + 45 * min],
    ['resets in 45m (2026-02-30 03:35)', now + 45 * min], ['resets in 45m (2026-12-27 25:99)', now + 45 * min],
    ['resets in 45m (2026-12-20 03:35)', now + 45 * min], ['resets in 45m (2026-12-27 03:35 UTC)', now + 45 * min],
    ['resets at 2026-12-27T03:35:00Z', Date.parse('2026-12-27T03:35:00Z')], ['resets at 2026-12-20T03:35:00Z', null],
    ['resets in (2026-12-20 03:35)', null], ['resets in 0m', null], ['resets in 3 days', null], ['resets in 3d 20hours', null],
    ['resets in 5m 2h', null], ['resets in 99999d', null], ['resets in a while', null],
    [`resets in ${'1'.repeat(100_000)}`, null], [`resets in ${' '.repeat(100_000)}(`, null],
  ])('reads the reset time from the message (%#)', (text, expected) => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      expect(parseTirionResult(envelope('failed', `Usage limit reached; ${text}`)).usageLimit?.resetAt).toBe(expected);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['usage limit', result(JSON.stringify({ outcome: { status: 'incomplete' }, usage_limit: { reason: 'usage limit reached' } }), 1)],
    ['rate limit', result(envelope('failed', 'rate limit reached'), 1)],
    ['login', result('', 1, 'login failed')], ['refresh', result('', 1, 'token refresh failed')],
    ['HTTP 5xx', result(envelope('failed', 'HTTP 503'), 1)], ['overload', result(envelope('failed', 'overloaded'), 1)],
    ['connection', result(envelope('cancelled'), 75, 'connection lost')],
    ['exit 75 with malformed output', result('bad JSON', 75)], ['unparseable', result('{truncated')],
    ['unknown', result(envelope('mysterious', 'unknown failure'), 12)], ['empty stdout', result('')],
    ['empty answer', result(envelope('completed'))], ['nonzero exit with answer', result(good, 1)],
  ])('pauses and replays the same call for %s', async (_kind, failure) => {
    const { capture, invoke, services, models, waits, raw, logs } = setup();
    capture.mockResolvedValueOnce(failure);
    const reset = vi.fn(() => Promise.resolve());
    const { call } = planCalls(models, undefined, services);
    expect((await call('writer', models.writer.primary, invoke, undefined, reset)).status).toBe('completed');
    expect(waits).toEqual([5 * min]);
    const comparable = (index: number) => capture.mock.calls[index]?.map((request) => ({ ...request,
      args: request.args.map((arg, i) => request.args[i - 1] === '--hooks-config' ? '<temporary config>' : arg) }));
    expect(comparable(0)).toEqual(comparable(1));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(raw[0]).toMatchObject({ role: 'writer', profile: 'plan', model: 'writer', code: failure.code, stdout: failure.stdout, stderr: failure.stderr });
    expect(logs).toEqual([expect.stringMatching(/^paused: writer provider failed .*next try in 5 min$/), 'pause ended after 5 min, provider health check passed, carrying on']);
  });

  it.each([
    [result(envelope('failed', 'Provider unavailable (session id: session-123)'), 1,
      'tirion: progress\nerror: stderr disagrees\nwarning: retry'), 'Provider unavailable'],
    [result(JSON.stringify({ error: 'The provider refused the request' }), 1, 'error: stderr disagrees'), 'The provider refused the request'],
    [result('{truncated', 1, 'error: earlier\r\n  error: last error (workspace_id=workspace-123)\r\ntrace\r\nwarning: noisy'), 'last error'],
    [result('', 1, 'first line\n provider unavailable \n\nworkspace id: workspace-123\nsession: session-123\ntirion: done\nwarning: noisy'), 'provider unavailable'],
    [result('', 1, 'tirion: done\nworkspace id: workspace-123\nwarning: noisy'), 'Tirion returned no parseable result JSON. (exit 1)'],
  ])('uses only the short diagnostic while keeping raw output (%#)', async (failure, reason) => {
    const { capture, services, models, logs, pauses, raw } = setup();
    capture.mockResolvedValueOnce(failure);
    const invoke = (selected: ReturnType<typeof model>) => callTirion({ capture }, 'fake-tirion', 'reviewer', selected, 'medium', cwd, join(cwd, 'attempt'), 'same call');
    await planCalls(models, undefined, services).call('reviewer', models.reviewer.primary, invoke);
    expect(logs[0]).toBe(`paused: reviewer provider failed (${reason}); next try in 5 min`);
    expect(pauses[0]?.reason).toBe(reason);
    expect(raw[0]).toMatchObject({ code: failure.code, stderr: failure.stderr, stdout: failure.stdout });
  });

  it('redacts long sign-in paths and preserves the diagnostic delimiters', () => {
    const prefix = 'No ChatGPT sign-in at ';
    const path = `C:/example/${' '.repeat(100_000)}credentials.json`;
    for (const suffix of ['', ' · sign in again', '\t"', '\r\nother diagnostic']) {
      expect(redactSignInFile(`${prefix}${path}${suffix}`)).toBe(`${prefix}<sign-in file>${suffix}`);
    }
    expect(redactSignInFile(`${prefix}\r\n${prefix}credentials.json`)).toBe(`${prefix}\r\n${prefix}<sign-in file>`);
    expect(redactSignInFile(`${prefix} · sign in again`)).toBe(`${prefix}<sign-in file>· sign in again`);
  });

  it('keeps diagnostic text after a long space run and omits workspace and session IDs', async () => {
    const { capture, invoke, models } = setup();
    capture.mockResolvedValueOnce(result('', 1,
      `error: Provider${' '.repeat(100_000)}unavailable ("workspace-id" = "example-private-id") · session__id example-session-id`));
    await expect(invoke(models.writer.primary)).rejects.toMatchObject({ message: 'Provider unavailable' });
  });

  it('defers ChatGPT review without an outage and rechecks only that profile on back-off', async () => {
    const { capture, invoke, models, services, health, logs, raw, waits, pauses } = setup();
    models.reviewer.primary = { profile: 'chatgpt', model: 'reviewer' };
    services.deferSignIn = true;
    const context = { id: 'review', review: { key: 'survivor', kind: 'test' as const } };
    const failed = JSON.stringify({ outcome: { status: 'failed' }, model_steps: 0, tools: { calls: 0 }, error: chatgptSignOut });
    capture.mockResolvedValueOnce(result(failed, 1, `error: ${chatgptSignOut}`));
    let plan = planCalls(models, undefined, services);
    const review = () => plan.call('reviewer', models.reviewer.primary, invoke, undefined, undefined, context);
    await expect(review()).rejects.toMatchObject({ kind: 'request', message: 'Waiting for sign-in: No ChatGPT sign-in at <sign-in file> · sign in again' });
    expect(pauses).toMatchObject([{ account: 'chatgpt', step: 0, until: 1000 + 5 * min }]);
    expect(waits).toEqual([]);
    expect(plan.nextSignIn()).toBe(1000 + 5 * min);
    await expect(plan.call('writer', models.writer.primary, invoke)).resolves.toMatchObject({ status: 'completed' });
    expect(health).not.toHaveBeenCalled();
    plan = planCalls(models, undefined, services, [...pauses]);
    await services.sleep(5 * min);
    health.mockRejectedValueOnce(new ModelInterruption('provider', chatgptSignOut));
    await expect(review()).rejects.toMatchObject({ kind: 'request' });
    expect(plan.nextSignIn()).toBe(1000 + 15 * min);
    await services.sleep(10 * min);
    await expect(review()).resolves.toMatchObject({ status: 'completed' });
    expect(health.mock.calls).toEqual([[models.reviewer.primary], [models.reviewer.primary]]);
    expect(pauses.every(({ account }) => account === 'chatgpt')).toBe(true);
    expect(logs.join('\n')).not.toMatch(/paused:|provider failed|TIRION_CREDENTIAL/);
    expect(JSON.stringify(raw)).not.toContain('TIRION_CREDENTIAL');
    expect(raw[0]?.stderr).toBe('error: No ChatGPT sign-in at <sign-in file> · sign in again');
    expect(plan.nextSignIn()).toBe(Infinity);
  });

  it('uses a different profile for review without rechecking the signed-out one first', async () => {
    const { models, services, health, waits, pauses } = setup();
    const primary = { profile: 'chatgpt', model: 'reviewer' };
    const alternate = { profile: 'other', model: 'independent' };
    models.reviewer = { primary, fallback: alternate };
    const run = vi.fn<(selected: typeof primary) => Promise<TirionRun>>()
      .mockRejectedValueOnce(new ModelInterruption('provider', chatgptSignOut)).mockResolvedValue(parseTirionResult(good));
    const { call } = planCalls(models, undefined, services);
    await expect(call('reviewer', primary, run)).resolves.toMatchObject({ model: alternate.model });
    await expect(call('reviewer', primary, run)).resolves.toMatchObject({ model: alternate.model });
    expect(run.mock.calls).toEqual([[primary], [alternate], [alternate]]);
    expect(pauses).toMatchObject([{ account: 'chatgpt' }]);
    expect(waits).toEqual([]);
    expect(health).not.toHaveBeenCalled();
    await services.sleep(5 * min);
    await expect(call('reviewer', primary, run)).resolves.toMatchObject({ model: primary.model });
    expect(health).toHaveBeenCalledExactlyOnceWith(primary);
  });

  it.each(['The ChatGPT session needs a new sign-in', 'The cached ChatGPT login is past its expiry'])('pauses for unrecognized ChatGPT login errors and retains the reason in the report: %s', async (reason) => {
    const start = Date.now();
    const date = '2026-07-11';
    const shift = { date, start, deadline: start + 30 * min, roundSize: 1, max: null };
    const { capture, invoke, health, services, waits, raw } = setup(undefined, start);
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo: 'local', packageDir: '.', mutate: [] }));
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'chatgpt', GS_WRITER_MODEL: 'w',
      GS_REVIEWER_PROFILE: 'other', GS_REVIEWER_MODEL: 'r' }, cwd);
    mkdirSync(settings.stateDir);
    const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', date);
    let sequence = 0;
    services.deadline = shift.deadline;
    services.pause = async (state) => { await nightStep(journal, `provider-pause:${String(++sequence)}`, () => state); };
    services.record = async (id, data) => { await nightStep(journal, id, () => data); };
    const failure = envelope('failed', reason);
    capture.mockResolvedValueOnce(result(failure, 1));
    try {
      expect(humanFix(reason)).toBeUndefined();
      await planCalls(settings.plans, undefined, services).call('writer', settings.hunt.writer, invoke);
      expect(waits).toEqual([5 * min]);
      expect(health).toHaveBeenCalledExactlyOnceWith(settings.hunt.writer);
      expect(health.mock.invocationCallOrder[0]).toBeLessThan(capture.mock.invocationCallOrder[1] ?? 0);
      expect(capture).toHaveBeenCalledTimes(2);
      expect(raw).toMatchObject([{ profile: 'chatgpt', stdout: failure }]);
      await runReporter(cwd, settings, journal, shift, {
        capture: () => Promise.reject(new Error('unexpected wording request')),
        run: () => Promise.reject(new Error('unexpected measurement request')),
      });
      expect(readFileSync(join(cwd, 'runs', `report-${date}-demo.md`), 'utf8')).toContain(reason);
    } finally { journal.close(); }
  });

  it('redacts only whole named secrets and recognizable token formats', () => {
    vi.stubEnv('GS_TIRION_ENV', 'DISPLAY_MODE');
    vi.stubEnv('DISPLAY_MODE', 'production');
    vi.stubEnv('PROVIDER_TOKEN', '1');
    vi.stubEnv('SHORT_API_KEY', 'failed');
    vi.stubEnv('PROVIDER_PASSWORD', 'a.b+c=d?');
    vi.stubEnv('SAMPLE_SECRET', 'test-value');
    const text = 'failed after 21s, exit 1; production; token: disabled; a.b+c=d?; pre-test-value test-value test-values';
    expect(safeModelError(text)).toBe('failed after 21s, exit 1; production; token: disabled; [redacted]; pre-test-value [redacted] test-values');
    const formatted = ['sk-ant-Example012345', 'ghp_Example0123456789', 'github_pat_Example0123456789',
      'xoxb-Example0123456789', 'eyJexample.payload.signature'];
    expect(safeModelError(`(${formatted.join(', ')}) Authorization: bearer opaqueValue123`))
      .toBe('([redacted], [redacted], [redacted], [redacted], [redacted]) Authorization: bearer [redacted]');
  });

  it('keeps raw diagnostics, redacts log text, and keeps retrying past 20 failures', async () => {
    const { capture, health, invoke, services, models, waits, raw, logs } = setup();
    vi.stubEnv('CUSTOM_PROVIDER_TOKEN', 'do-not-log-this');
    capture.mockImplementationOnce(() => { throw new Error('could not launch'); });
    for (let i = 1; i < 20; i++) health.mockImplementationOnce((selected) => callTirion({
      capture: () => Promise.resolve(result('', 77, 'new error\nBearer do-not-log-this')),
    }, 'fake-tirion', 'health', selected, 'low', cwd, join(cwd, 'probe'), 'Reply with the word ok.'));
    const { call } = planCalls(models, undefined, services);
    await call('writer', models.writer.primary, invoke);
    expect(waits.map((ms) => ms / min)).toEqual([5, 10, 20, ...Array<number>(17).fill(30)]);
    expect(raw).toHaveLength(20);
    expect(raw[1]?.stderr).toContain('do-not-log-this');
    expect(logs.join('\n')).not.toContain('do-not-log-this');
    expect(logs[1]).toBe('still paused: Bearer [redacted]; next try in 10 min');
    capture.mockResolvedValueOnce(result('', 1));
    await call('writer', models.writer.primary, invoke);
    expect(waits.at(-1)).toBe(5 * min);
    expect(capture).toHaveBeenCalledTimes(4);
    expect(health).toHaveBeenCalledTimes(21);
  });

  it('uses only an explicit, independent fallback and does not pause if it succeeds', async () => {
    const valid = setup('writer-alt');
    valid.capture.mockResolvedValueOnce(result('', 75));
    expect((await planCalls(valid.models, undefined, valid.services).call('writer', valid.models.writer.primary, valid.invoke)).model).toBe('writer-alt');
    expect(valid.waits).toEqual([]);
    const invalid = setup('REVIEWER');
    invalid.capture.mockResolvedValueOnce(result('', 75));
    expect((await planCalls(invalid.models, undefined, invalid.services).call('writer', invalid.models.writer.primary, invalid.invoke)).model).toBe('writer');
    expect(invalid.waits).toEqual([5 * min]);
  });

  it('reopens the durable journal after a kill during a wait and uses only the remaining wait', async () => {
    const { capture, invoke, services, models, waits, health } = setup();
    const dir = join(cwd, 'state');
    mkdirSync(dir);
    let journal = await openScoutJournal(dir, 'night', 'episode');
    let sequence = 0;
    services.pause = async (state) => { await nightStep(journal, `provider-pause:${String(++sequence)}`, () => state); };
    capture.mockResolvedValueOnce(result('', 75));
    health.mockRejectedValueOnce(new ModelInterruption('provider', 'still down'));
    const sleep = services.sleep;
    services.sleep = async (ms) => {
      if (ms === 5 * min) return sleep(ms);
      await sleep(2 * min);
      throw new Error('killed');
    };
    try {
      await expect(planCalls(models, undefined, services).call('writer', models.writer.primary, invoke)).rejects.toThrow('killed');
    } finally { journal.close(); }
    services.sleep = sleep;
    journal = await openScoutJournal(dir, 'night', 'episode');
    try {
      const saved = pauseHistory(await journalRecords(dir, 'night', 'episode')).at(-1);
      expect(saved).toMatchObject({ start: 1000, step: 1, until: 1000 + 15 * min, end: null });
      health.mockRejectedValueOnce(new ModelInterruption('provider', 'still down after restart'));
      await planCalls(models, saved, services).call('writer', models.writer.primary, invoke);
      expect(waits).toEqual([5 * min, 2 * min, 8 * min, 20 * min]);
      expect(health).toHaveBeenCalledTimes(3);
      expect(capture).toHaveBeenCalledTimes(2);
    } finally { journal.close(); }
  });

  it.each([
    ['reviewer', '12'], ['reporter', '12'], ['health', '1'], ['writer', '20'],
  ] as const)('sets tool permissions and model-request limits for %s', async (role, maxRequests) => {
    let hooks = '';
    const capture = vi.fn<CaptureRunner['capture']>(({ args }) => {
      hooks = readFileSync(args[args.indexOf('--hooks-config') + 1] ?? '', 'utf8');
      return Promise.resolve(result(good));
    });
    await callTirion({ capture }, 'fake-tirion', role, model(role), 'medium', cwd, cwd, 'test');
    expect(JSON.parse(hooks)).toEqual({ hooks: { PermissionRequest: [{ matcher: '*', hooks: [
      { type: 'command', command: process.execPath, args: [expect.stringMatching(/deny-permission\.js$/)] },
    ] }] } });
    const args = capture.mock.calls[0]?.[0].args ?? [];
    expect(args[args.indexOf('--prompt-permission-mode') + 1]).toBe('fail-on-ask');
    expect(args[args.indexOf('--access') + 1]).toBe(role === 'writer' ? 'workspace' : 'manual');
    expect(args.flatMap((flag, i) => flag === '--deny-tool' ? [args[i + 1]] : [])).toEqual(
      role === 'writer' ? [] : ['shell', 'cargo_verify', 'cargo_refresh_facts']);
    expect(args[args.indexOf('--timeout') + 1]).toBe(role === 'health' ? '15' : '180');
    expect(args[args.indexOf('--max-model-requests') + 1]).toBe(maxRequests);
    expect(args[1]).toContain('read-only copies of related packages in .graveyard-reference/ when present. Use relative paths and never search outside this folder.');
    if (role !== 'writer') expect(args[args.indexOf('--mode') + 1]).toBe('ask');
    else expect(args).not.toContain('--mode');
  });

  it.each(['completes', 'fails to start'])('passes a long prompt in a private file that is removed when Tirion %s', async (ending) => {
    const prompt = `@${'long “prompt” → '.repeat(3000)}`;
    let path = '';
    let held = '';
    const capture = vi.fn<CaptureRunner['capture']>(({ args }) => {
      path = args[1]?.slice(1) ?? '';
      held = readFileSync(path, 'utf8');
      return ending === 'completes' ? Promise.resolve(result(good)) : Promise.reject(new Error('spawn ENOENT'));
    });
    const call = callTirion({ capture }, 'fake-tirion', 'reviewer', model('reviewer'), 'medium', cwd, cwd, prompt);
    if (ending === 'completes') await expect(call).resolves.toMatchObject({ status: 'completed' });
    else await expect(call).rejects.toMatchObject({ kind: 'provider', message: 'Could not start Tirion (fake-tirion): spawn ENOENT' });
    const args = capture.mock.calls[0]?.[0].args ?? [];
    expect(args.slice(0, 2)).toEqual(['-p', `@${path}`]);
    expect(isAbsolute(path)).toBe(true);
    expect(held).toBe(`${prompt}\n\n${folderReminder}`);
    expect(Math.max(...args.map((arg) => arg.length))).toBeLessThanOrEqual(20_000);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(path, '..'))).toBe(false);
  });

  it.each([
    ['unchanged', 'Review @this.', 'Review @this.'],
    ['with its leading @ escaped', '@file is literal text.', '@@file is literal text.'],
    ['unchanged at exactly 20,000 characters', 'x'.repeat(20_000 - 2 - folderReminder.length), 'x'.repeat(20_000 - 2 - folderReminder.length)],
  ])('passes a short prompt %s', async (_name, prompt, expected) => {
    const { capture } = setup();
    await callTirion({ capture }, 'fake-tirion', 'reviewer', model('reviewer'), 'medium', cwd, cwd, prompt);
    expect(capture.mock.calls[0]?.[0].args.slice(0, 2)).toEqual(['-p', `${expected}\n\n${folderReminder}`]);
  });

  it('records health calls separately and abandons a repeat request error without another wait', async () => {
    const { capture, health, invoke, services, models, waits, pauses } = setup('fallback');
    const { call } = planCalls(models, undefined, services);
    const records: ModelCall[] = [];
    services.record = (id, record) => { if (id.startsWith('call:')) records.push(record); return Promise.resolve(); };
    health.mockRejectedValueOnce(new ModelInterruption('provider', 'provider unavailable'));
    capture.mockResolvedValueOnce(result('', 75)).mockResolvedValueOnce(result('', 75)).mockResolvedValueOnce(result('', 1, 'same request refused'));
    await expect(call('writer', models.writer.primary, invoke)).rejects.toMatchObject({ kind: 'request',
      message: 'Provider health check passed, but this call failed again: same request refused' });
    expect(waits).toEqual([5 * min, 10 * min]);
    expect(health.mock.calls).toEqual([[model('fallback')], [model('fallback')]]);
    expect(records.map(({ role, model: name, status }) => [role, name, status])).toEqual([
      ['writer', 'writer', 'provider'], ['writer', 'fallback', 'provider'], ['health', 'fallback', 'provider'],
      ['health', 'fallback', 'completed'], ['writer', 'fallback', 'provider'],
    ]);
    expect(pauses.at(-1)?.end).toBe(1000 + 15 * min);
    expect(call.activeTime?.()).toBe(1000);
    await expect(call('writer', models.writer.primary, invoke)).resolves.toMatchObject({ status: 'completed' });
  });

  it('honors an announced usage reset before probing', async () => {
    const { capture, invoke, health, services, models, waits } = setup();
    capture.mockResolvedValueOnce(result(JSON.stringify({ outcome: { status: 'incomplete' },
      usage_limit: { reset_at: new Date(1000 + 45 * min).toISOString() } }), 1));
    await planCalls(models, undefined, services).call('writer', models.writer.primary, invoke);
    expect(waits).toEqual([45 * min]);
    expect(health).toHaveBeenCalledOnce();
  });

  it('health-checks once before reusing a model when a pause expires during sleep', async () => {
    const { capture, invoke, health, services, models, waits, pauses } = setup();
    const sleep = services.sleep;
    services.sleep = (ms) => sleep(ms + 30 * min);
    services.deadline = 1000 + 40 * min;
    capture.mockResolvedValueOnce(result(envelope('failed', 'HTTP 503'), 1));
    await planCalls(models, undefined, services).call('writer', models.writer.primary, invoke);
    expect(waits).toEqual([35 * min]);
    expect(health).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(health.mock.invocationCallOrder[0]).toBeLessThan(capture.mock.invocationCallOrder[1] ?? 0);
    expect(pauses.map(({ end }) => end)).toEqual([null, 1000 + 35 * min]);
  });

  it('recognizes a fail-on-ask diagnostic when Tirion exits without JSON', async () => {
    const capture = vi.fn(() => Promise.resolve(result('', 1,
      'permission: glob, **/package.json, denied under fail-on-ask: reads outside this workspace')));
    await expect(callTirion({ capture }, 'fake-tirion', 'reviewer', model('reviewer'), 'medium', cwd, cwd, 'test'))
      .rejects.toMatchObject({ kind: 'permission', message: 'Permission denied for glob **/package.json' });
  });

  it('does not classify permission wording without a structured stop as permission', async () => {
    const capture = vi.fn(() => Promise.resolve(result(envelope('failed'), 1, 'permission: shell, denied')));
    await expect(callTirion({ capture }, 'fake-tirion', 'reviewer', model('reviewer'), 'medium', cwd, cwd, 'test'))
      .rejects.toMatchObject({ kind: 'provider' });
  });

  it('ends at the deadline without trying the call again', async () => {
    const { capture, health, invoke, services, models, waits, pauses } = setup();
    services.deadline = 1000 + 2 * min;
    capture.mockResolvedValueOnce(result('', 75));
    await expect(planCalls(models, undefined, services).call('writer', models.writer.primary, invoke)).rejects.toMatchObject({ kind: 'deadline' });
    expect(waits).toEqual([2 * min]);
    expect(pauses.at(-1)?.end).toBe(services.deadline);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(health).not.toHaveBeenCalled();
  });

  it('records a pre-cutoff reviewer call that reaches its own timeout after cutoff', async () => {
    const { services, models, health } = setup();
    services.deadline = 2000;
    const record = vi.fn<PlanServices['record']>(() => Promise.resolve());
    services.record = record;
    const invoke = vi.fn(async () => {
      await services.sleep(8000);
      throw new ModelInterruption('timeout', 'Reviewer timed out.');
    });
    const { call } = planCalls(models, undefined, services);
    await expect(call('reviewer', models.reviewer.primary, invoke)).rejects.toMatchObject({ kind: 'timeout' });
    expect(record).toHaveBeenLastCalledWith(expect.stringMatching(/^call:/), expect.objectContaining({ status: 'timeout', elapsed: 8000 }));
    expect(invoke).toHaveBeenCalledOnce();
    expect(health).not.toHaveBeenCalled();
  });

  it('does not probe at the deadline if no review is waiting', async () => {
    const { health, services, models } = setup();
    services.deadline = 1000;
    services.claimGrace = vi.fn(() => Promise.resolve(true));
    const initial: Pause = { start: 0, end: null, until: 5 * min, step: 0, role: 'reviewer', reason: 'outage' };
    await expect(planCalls(models, initial, services).wait()).rejects.toMatchObject({ kind: 'deadline' });
    expect(health).not.toHaveBeenCalled();
    expect(services.claimGrace).not.toHaveBeenCalled();
  });

  it.each(['probe', 'review'] as const)('does not repeat the deadline probe or review after a kill during the %s', async (cut) => {
    const { health, services, models } = setup();
    services.deadline = 1000;
    const selected = models.reviewer.primary;
    let journal = await openScoutJournal(cwd, 'night', 'shift');
    let sequence = 0;
    services.claimGrace = () => claimDeadlineReview(journal);
    services.pause = async (state) => { await nightStep(journal, `provider-pause:${String(++sequence)}`, () => state); };
    const initial: Pause = { start: 0, end: null, until: 5 * min, step: 0, role: 'reviewer', reason: 'outage', selected };
    const review = vi.fn(() => Promise.reject(new Error('worker killed')));
    if (cut === 'probe') health.mockRejectedValueOnce(new Error('worker killed'));
    const context = { id: 'review', readyAt: 900 };
    try {
      await services.pause(initial, 'paused');
      await expect(planCalls(models, initial, services).call('reviewer', selected, review, undefined, undefined, context))
        .rejects.toThrow('worker killed');
    } finally { journal.close(); }
    journal = await openScoutJournal(cwd, 'night', 'shift');
    try {
      const saved = pauseHistory(await journalRecords(cwd, 'night', 'shift')).at(-1);
      await expect(planCalls(models, saved, services).call('reviewer', selected, review, undefined, undefined, context))
        .rejects.toMatchObject({ kind: 'deadline' });
      expect(health).toHaveBeenCalledExactlyOnceWith(selected);
      expect(review).toHaveBeenCalledTimes(cut === 'review' ? 1 : 0);
    } finally { journal.close(); }
  });

  it.each([
    ["Claude Code isn't signed in · sign in with `claude auth login`", 'Signed out'],
    ["Claude Code's sign-in has expired", 'Sign-in expired'],
    ['This Claude plan is unavailable', 'Plan unavailable for this account'],
    ['This Claude plan refused your account', 'Plan unavailable for this account'],
    ['GitHub returned HTTP 401. Check the token and its permissions.', 'Token refused'],
    ['SonarQube returned HTTP 403. Check the token and its permissions.', 'Token refused'],
    ['Remote Git push was refused (HTTP 403). Check repository access and token permissions.', 'Token refused'],
  ])('recognizes %s as requiring a person', (reason, state) => {
    expect(humanFix(reason)?.state).toBe(state);
  });

  it.each(['usage limit reached', 'HTTP 503', 'timed out', 'connection lost', 'Claude service unavailable',
    'GitHub returned HTTP 403.', 'SonarQube returned HTTP 404. Check that the resource exists and is accessible.',
  ])('does not ask for help for %s', (reason) => { expect(humanFix(reason)).toBeUndefined(); });

  it('retries a cancelled call when the network is down without charging a survivor timeout', async () => {
    const { capture, invoke, services, models, waits, pauses } = setup();
    services.connected = () => Promise.resolve(false);
    services.waitForNetwork = async () => { await services.sleep(10_000); return true; };
    capture.mockResolvedValueOnce(result(envelope('cancelled'), 143));
    await planCalls(models, undefined, services).call('writer', models.writer.primary, invoke);
    expect(waits).toEqual([10_000]);
    expect(pauses).toEqual([]);
    expect(capture).toHaveBeenCalledTimes(2);
  });
});
