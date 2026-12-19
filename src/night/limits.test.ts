import { describe, expect, it, vi } from 'vitest';
import { parseTirionResult, type TirionRun } from '../tirion.js';
import { quarterHour } from './index.js';
import { parseModel, planCalls, type ModelCall, type PlanModels } from './limits.js';

const model = (name: string) => ({ profile: 'plan', model: name });
const ok: TirionRun = { status: 'completed', limit: null, diagnostic: '', reply: { answer: 'ok', tokens: null, subscription_covered_usd_micros: null } };
const limited = (resetAt: number | null): TirionRun => ({ ...ok, status: 'incomplete', usageLimit: { reason: 'plan quota', resetAt } });

function setup(fallback = 'writer-alt') {
  let now = 1000;
  const history: ModelCall[] = [];
  const waits: number[] = [];
  const logs: string[] = [];
  const models: PlanModels = { writer: { primary: model('writer'), fallback: model(fallback) },
    reviewer: { primary: model('reviewer'), fallback: model('reviewer-alt') } };
  const services = { now: () => now, sleep: (ms: number) => { waits.push(ms); now += ms; return Promise.resolve(); },
    record: (_id: string, call: ModelCall) => { if (call.status !== 'started') history.push(call); return Promise.resolve(); },
    log: (message: string) => { logs.push(message); } };
  return { call: planCalls(models, history, services), services, models, history, waits, logs };
}

describe('plan usage limits', () => {
  it('reads a provider limit separately from the per-request limit', () => {
    const reset = '2026-07-11T22:00:00Z';
    const result = parseTirionResult(JSON.stringify({ outcome: { status: 'incomplete', reason: 'usage_limit' }, usage_limit: { reset_at: reset } }));
    expect(result.usageLimit?.resetAt).toBe(Date.parse(reset));
    expect(result.limit).toBeNull();
    expect(parseModel('profile/provider/model', 'TEST')).toEqual({ profile: 'profile', model: 'provider/model' });
    expect(() => parseModel('wrong', 'TEST')).toThrow('profile/model');
  });

  it('switches the affected role and keeps the fallback after a restart', async () => {
    const { call, models, services, history, waits } = setup();
    const invoke = vi.fn(() => Promise.resolve(ok)).mockResolvedValueOnce(limited(2000));
    const reset = vi.fn(() => Promise.resolve());
    expect((await call('writer', models.writer.primary, invoke, undefined, reset)).model).toBe('writer-alt');
    expect(reset).toHaveBeenCalledTimes(1);
    const resume = planCalls(models, history, services);
    expect((await resume('writer', models.writer.primary, invoke)).model).toBe('writer-alt');
    expect((await resume('reviewer', models.reviewer.primary, invoke, 'writer-alt')).model).toBe('reviewer');
    expect(history.map(({ model, status }) => `${model}:${status}`)).toEqual([
      'writer:usage-limit', 'writer-alt:completed', 'writer-alt:completed', 'reviewer:completed',
    ]);
    expect(waits).toEqual([]);
  });

  it('waits for a reset if both plans are limited and uses 15 minutes without reset data', async () => {
    const { call, models, waits, logs } = setup();
    const invoke = vi.fn(() => Promise.resolve(ok)).mockResolvedValueOnce(limited(null)).mockResolvedValueOnce(limited(null));
    expect((await call('writer', models.writer.primary, invoke)).model).toBe('writer');
    expect(waits).toEqual([quarterHour]);
    expect(logs.join(' ')).toContain('paused');
    expect(logs.join(' ')).toContain('resumed');
  });

  it('does not use a peer model or a model that wrote the proposal', async () => {
    const { call, models, waits } = setup('REVIEWER');
    const invoke = vi.fn(() => Promise.resolve(ok)).mockResolvedValueOnce(limited(2000));
    expect((await call('writer', models.writer.primary, invoke)).model).toBe('writer');
    expect(waits).toEqual([1000]);
    invoke.mockResolvedValueOnce(limited(3000));
    expect((await call('reviewer', models.reviewer.primary, invoke, 'reviewer-alt')).model).toBe('reviewer');
    expect(waits).toEqual([1000, 1000]);
  });
});
