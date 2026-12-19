import { randomUUID } from 'node:crypto';
import type { JsonObject } from '@future-agi/omega-core';
import { ConfigError, type ModelSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import type { PlanCall } from '../tirion.js';
import { quarterHour } from './index.js';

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
export type PlanServices = {
  now: () => number; sleep: (ms: number) => Promise<void>;
  record: (id: string, call: ModelCall) => Promise<void>;
  log: (message: string) => void | Promise<void>;
};
const keyOf = ({ profile, model }: ModelSettings) => JSON.stringify([profile, model.toLowerCase()]);
const same = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase();

export function planCalls(models: PlanModels, history: ModelCall[], services: PlanServices): PlanCall {
  const blocked = new Map<string, { until: number; reason: string }>();
  for (const call of history) if (call.blockedUntil !== null) {
    blocked.set(keyOf(call), { until: call.blockedUntil, reason: call.reason ?? 'provider usage limit' });
  }
  const until = (model: ModelSettings) => blocked.get(keyOf(model))?.until ?? 0;
  function choices(role: PlanRole, primary: ModelSettings, forbidden?: string) {
    const peer = models[role === 'writer' ? 'reviewer' : 'writer'];
    const alternate = models[role].fallback;
    const peerUsesFallback = until(peer.primary) > services.now() && peer.fallback && until(peer.fallback) <= services.now();
    const valid = alternate && !same(alternate.model, peer.primary.model) &&
      !(peerUsesFallback && same(alternate.model, peer.fallback?.model)) && !same(alternate.model, primary.model);
    return (valid ? [primary, alternate] : [primary]).filter(({ model }) => !same(model, forbidden));
  }
  return async (role, primary, run, forbidden, reset) => {
    let paused = false;
    for (;;) {
      const options = choices(role, primary, forbidden);
      if (!options.length) throw new Error(`No independent ${role} model for this attempt.`);
      const model = options.find((candidate) => until(candidate) <= services.now());
      if (!model) {
        const first = options.reduce((a, b) => until(a) <= until(b) ? a : b);
        await services.log(`${role} paused: ${blocked.get(keyOf(first))?.reason ?? 'usage limit'}; retry at ${new Date(until(first)).toISOString()}`);
        paused = true;
        await services.sleep(Math.min(2 ** 31 - 1, Math.max(1, until(first) - services.now())));
        continue;
      }
      if (paused) { await services.log(`${role} resumed with ${model.profile}/${model.model}`); paused = false; }
      const id = randomUUID();
      const started = services.now();
      const base = { role, ...model, started, elapsed: 0, tokens: null, blockedUntil: null, reason: null };
      await services.record(`call-started:${id}`, { ...base, status: 'started' });
      const result = await run(model).catch(async (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        await services.record(`call:${id}`, { ...base, elapsed: services.now() - started, status: 'failed', reason });
        throw error;
      });
      const limit = result.usageLimit;
      const end = services.now();
      const blockedUntil = limit ? (limit.resetAt && limit.resetAt > end ? limit.resetAt : end + quarterHour) : null;
      await services.record(`call:${id}`, { ...base, elapsed: end - started, status: limit ? 'usage-limit' : result.status,
        tokens: result.reply.tokens, blockedUntil, reason: limit?.reason ?? null });
      if (blockedUntil === null) return { ...result, model: model.model };
      blocked.set(keyOf(model), { until: blockedUntil, reason: limit?.reason ?? 'provider usage limit' });
      await services.log(`${role} ${model.profile}/${model.model}: ${limit?.reason ?? 'provider usage limit'}`);
      await reset?.();
    }
  };
}
