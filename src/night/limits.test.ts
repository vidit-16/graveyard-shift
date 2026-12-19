import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { journalRecords, openScoutJournal } from '../journal.js';
import { callTirion, parseTirionResult, safeModelError } from '../tirion.js';
import { nightStep } from './index.js';
import { parseModel, pauseHistory, planCalls, type Pause, type PlanModels, type PlanServices, type ProviderError } from './limits.js';

const model = (name: string) => ({ profile: 'plan', model: name });
const envelope = (status: string, error?: string) => JSON.stringify({ outcome: { status }, error });
const good = JSON.stringify({ outcome: { status: 'completed' }, final_text: 'ok' });
const result = (stdout: string, code = 0, stderr = '') => ({ stdout, code, stderr, signal: null });
const min = 60_000;

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'gs-provider-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });

function setup(fallback?: string) {
  let now = 1000;
  const waits: number[] = [];
  const logs: string[] = [];
  const pauses: Pause[] = [];
  const raw: ProviderError[] = [];
  const models: PlanModels = { writer: { primary: model('writer'), ...(fallback ? { fallback: model(fallback) } : {}) },
    reviewer: { primary: model('reviewer') } };
  const services: PlanServices = { now: () => now, deadline: Infinity, sleep: (ms) => { waits.push(ms); now += ms; return Promise.resolve(); },
    connected: () => Promise.resolve(true), waitForNetwork: () => Promise.resolve(true),
    record: () => Promise.resolve(), raw: (error) => { raw.push(error); },
    pause: (state, message) => { pauses.push(state); logs.push(message); return Promise.resolve(); } };
  const capture = vi.fn(() => Promise.resolve(result(good)));
  const invoke = (selected: ReturnType<typeof model>) => callTirion({ capture }, 'fake-tirion', 'writer', selected, 'medium', cwd, join(cwd, 'attempt'), 'same call');
  return { services, models, capture, invoke, waits, logs, pauses, raw };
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
    expect(capture.mock.calls[0]).toEqual(capture.mock.calls[1]);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(raw[0]).toMatchObject({ role: 'writer', profile: 'plan', model: 'writer', code: failure.code, stdout: failure.stdout, stderr: failure.stderr });
    expect(logs).toEqual([expect.stringMatching(/^paused: writer provider failed .*next try in 5 min$/), 'pause ended after 5 min, carrying on']);
  });

  it.each([
    [result(envelope('failed', "Claude Code isn't signed in · sign in with claude auth login (session id: session-123)"), 1,
      'tirion: progress\nerror: stderr disagrees\nwarning: retry'), "Claude Code isn't signed in · sign in with claude auth login"],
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
    const { capture, invoke, services, models, waits, raw, logs } = setup();
    vi.stubEnv('CUSTOM_PROVIDER_TOKEN', 'do-not-log-this');
    capture.mockImplementationOnce(() => { throw new Error('could not launch'); });
    for (let i = 1; i < 20; i++) capture.mockResolvedValueOnce(result('', 77, 'new error\nBearer do-not-log-this'));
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
    expect(capture).toHaveBeenCalledTimes(23);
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
    const { capture, invoke, services, models, waits } = setup();
    const dir = join(cwd, 'state');
    mkdirSync(dir);
    let journal = await openScoutJournal(dir, 'night', 'episode');
    let sequence = 0;
    services.pause = async (state) => { await nightStep(journal, `provider-pause:${String(++sequence)}`, () => state); };
    capture.mockResolvedValueOnce(result('', 75));
    const sleep = services.sleep;
    services.sleep = async () => { await sleep(2 * min); throw new Error('killed'); };
    try {
      await expect(planCalls(models, undefined, services).call('writer', models.writer.primary, invoke)).rejects.toThrow('killed');
    } finally { journal.close(); }
    services.sleep = sleep;
    journal = await openScoutJournal(dir, 'night', 'episode');
    try {
      const saved = pauseHistory(await journalRecords(dir, 'night', 'episode')).at(-1);
      expect(saved).toMatchObject({ start: 1000, step: 0, until: 1000 + 5 * min, end: null });
      await planCalls(models, saved, services).call('writer', models.writer.primary, invoke);
      expect(waits).toEqual([2 * min, 3 * min]);
    } finally { journal.close(); }
  });

  it('ends at the deadline without trying the call again', async () => {
    const { capture, invoke, services, models, waits, pauses } = setup();
    services.deadline = 1000 + 2 * min;
    capture.mockResolvedValueOnce(result('', 75));
    await expect(planCalls(models, undefined, services).call('writer', models.writer.primary, invoke)).rejects.toMatchObject({ kind: 'deadline' });
    expect(waits).toEqual([2 * min]);
    expect(pauses.at(-1)?.end).toBe(services.deadline);
    expect(capture).toHaveBeenCalledTimes(1);
  });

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
