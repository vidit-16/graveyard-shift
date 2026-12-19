import { randomUUID } from 'node:crypto';
import type { JsonObject } from '@future-agi/omega-core';
import { ConfigError, type ModelSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import { ModelInterruption, safeModelError, type PlanCall, type TirionErrorDetails } from '../tirion.js';
import { oneLine } from '../scout/log.js';

export function parseModel(value: string | undefined, key: string): ModelSettings | undefined {
  if (value === undefined) return undefined;
  const slash = value.indexOf('/');
  const profile = value.slice(0, slash).trim();
  const model = value.slice(slash + 1).trim();
  if (slash < 1 || !profile || !model) throw new ConfigError(`${key} must be profile/model.`);
  return { profile, model };
}

export type PlanModels = Record<PlanRole, { primary: ModelSettings; fallback?: ModelSettings }>;
export type ModelCall = { role: PlanRole | 'reporter'; profile: string; model: string; started: number; elapsed: number;
  status: string; tokens: JsonObject | null; blockedUntil: number | null; reason: string | null };
export type ProviderError = TirionErrorDetails & ModelSettings & { time: string; role: PlanRole };
export type Pause = { start: number; step: number; until: number; reason: string; role: PlanRole; end: number | null; trigger?: string };
export type PlanServices = {
  now: () => number; sleep: (ms: number) => Promise<void>; deadline: number;
  connected: () => Promise<boolean>; waitForNetwork: () => Promise<boolean>;
  record: (id: string, call: ModelCall) => Promise<void>;
  pause: (state: Pause, message: string) => Promise<void>;
  raw: (error: ProviderError) => void;
};
const same = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase();
const minutes = [5, 10, 20, 30];
export const backoff = (step: number) => (minutes[Math.min(step, minutes.length - 1)] ?? 30) * 60_000;

export function pauseHistory(rows: readonly { stepId: string; status: string; result?: unknown }[]): Pause[] {
  const prefix = 'provider-pause:';
  return rows.filter(({ stepId, status }) => stepId.startsWith(prefix) && status === 'succeeded')
    .sort((a, b) => Number(a.stepId.slice(prefix.length)) - Number(b.stepId.slice(prefix.length)))
    .map(({ result }) => result as Pause);
}

export const pauseEnd = (pause: Pause, end: number, continuation: string) =>
  `pause ended after ${String(Math.round((end - pause.start) / 60_000))} min, ${continuation}`;

export function planCalls(models: PlanModels, initial: Pause | undefined, services: PlanServices) {
  let active = initial?.end === null ? initial : undefined;
  async function pause(role: PlanRole, reason: string, trigger?: string) {
    const now = services.now();
    const step = active ? active.step + 1 : 0;
    const delay = backoff(step);
    const line = oneLine(safeModelError(reason));
    const error = line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
    const state: Pause = { start: active?.start ?? now, step, until: now + delay, reason: error, role, end: null, ...(trigger ? { trigger } : {}) };
    await services.pause(state, `${active ? `still paused: ${error}` : `paused: ${role} provider failed (${error})`}; next try in ${String(delay / 60_000)} min`);
    active = state;
  }
  async function end(when: number, continuation: string) {
    if (!active) return;
    await services.pause({ ...active, end: when }, pauseEnd(active, when, continuation));
    active = undefined;
  }
  const deadline = () => new ModelInterruption('deadline', 'night deadline reached');
  async function wait() {
    const remaining = active ? Math.min(active.until, services.deadline) - services.now() : 0;
    if (remaining > 0) await services.sleep(remaining);
    if (services.now() >= services.deadline) {
      await end(Math.max(active?.start ?? 0, services.deadline), 'night deadline reached');
      throw deadline();
    }
  }
  const call: PlanCall = async (role, primary, run, forbidden, reset) => {
    const peer = models[role === 'writer' ? 'reviewer' : 'writer'];
    const alternate = models[role].fallback;
    const valid = alternate && !same(alternate.model, peer.primary.model) && !same(alternate.model, primary.model);
    const options = (valid ? [primary, alternate] : [primary]).filter(({ model }) => !same(model, forbidden));
    if (!options.length) throw new Error(`No independent ${role} model for this attempt.`);
    for (;;) {
      await wait();
      let reason = '';
      for (const model of options) {
        for (;;) {
          const id = randomUUID();
          const started = services.now();
          const base = { role, ...model, started, elapsed: 0, tokens: null, blockedUntil: null, reason: null };
          await services.record(`call-started:${id}`, { ...base, status: 'started' });
          let result;
          try { result = await run(model); }
          catch (error) {
            if (!(error instanceof ModelInterruption) || error.kind === 'deadline') throw error;
            const online = await services.connected();
            reason = safeModelError(error.message);
            await services.record(`call:${id}`, { ...base, elapsed: services.now() - started, status: online ? error.kind : 'offline', reason });
            services.raw({ ...(error.details ?? { code: null, stdout: '', stderr: '' }),
              time: new Date(services.now()).toISOString(), role, ...model });
            await reset?.();
            if (online) {
              if (error.kind === 'timeout') throw error;
              break;
            }
            if (!await services.waitForNetwork()) { await end(services.deadline, 'night deadline reached'); throw deadline(); }
            continue;
          }
          await services.record(`call:${id}`, { ...base, elapsed: services.now() - started, status: result.status, tokens: result.reply.tokens });
          await end(services.now(), 'carrying on');
          return { ...result, model: model.model };
        }
      }
      await pause(role, reason);
    }
  };
  return { call, pause, wait };
}
