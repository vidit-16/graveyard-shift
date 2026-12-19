import { randomUUID } from 'node:crypto';
import type { JsonObject } from '@future-agi/omega-core';
import { ConfigError, type ModelSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import { ModelInterruption, safeModelError, type PlanCall, type TirionErrorDetails, type TirionRun } from '../tirion.js';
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
export type ModelCall = { role: PlanRole | 'reporter' | 'health'; profile: string; model: string; started: number; elapsed: number;
  status: string; tokens: JsonObject | null; blockedUntil: number | null; reason: string | null };
export type ProviderError = TirionErrorDetails & ModelSettings & { time: string; role: PlanRole | 'health' };
export type Pause = { start: number; step: number; until: number; reason: string; role: PlanRole; end: number | null;
  trigger?: string; selected?: ModelSettings; request?: string; recovered?: boolean; healthPermission?: boolean };
export type PlanServices = {
  now: () => number; sleep: (ms: number) => Promise<void>; deadline: number;
  connected: () => Promise<boolean>; waitForNetwork: () => Promise<boolean>;
  record: (id: string, call: ModelCall) => Promise<void>;
  pause: (state: Pause, message: string) => Promise<void>;
  raw: (error: ProviderError) => void;
  health: (model: ModelSettings) => Promise<TirionRun>;
  claimGrace?: () => Promise<boolean>;
  scope?: string;
  healthBudgetMs?: number;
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
  let recovered = initial?.recovered ? initial : undefined;
  let waitingMs = 0;
  let graceUsed = false;
  async function waiting<T>(action: () => Promise<T>) {
    const start = services.now();
    try { return await action(); } finally { waitingMs += services.now() - start; }
  }
  async function pause(role: PlanRole, reason: string, trigger?: string, selected?: ModelSettings, request?: string, resetAt?: number | null) {
    const now = services.now();
    const step = active ? active.step + 1 : 0;
    const delay = Math.max(backoff(step), (resetAt ?? now) - now);
    const line = oneLine(safeModelError(reason));
    const error = line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
    const state: Pause = { start: active?.start ?? now, step, until: now + delay, reason: error, role, end: null,
      ...(trigger ? { trigger } : {}), ...(selected ? { selected } : {}), ...(request ? { request } : {}) };
    await services.pause(state, `${active ? `still paused: ${error}` : `paused: ${role} provider failed (${error})`}; next try in ${String(Math.ceil(delay / 60_000))} min`);
    active = state;
  }
  async function end(when: number, outcome: 'healthy' | 'permission' | 'deadline') {
    if (!active) return;
    const state = { ...active, end: when, ...(outcome === 'deadline' ? {} : { recovered: true }),
      ...(outcome === 'permission' ? { healthPermission: true } : {}) };
    const continuation = outcome === 'healthy' ? 'provider health check passed, carrying on'
      : outcome === 'permission' ? 'health check stopped on permissions' : 'night deadline reached';
    await services.pause(state, pauseEnd(active, when, continuation));
    recovered = state.recovered ? state : undefined;
    active = undefined;
  }
  const deadline = () => new ModelInterruption('deadline', 'night deadline reached');
  const checkDeadline = async () => {
    if (services.now() < services.deadline) return;
    await end(Math.max(active?.start ?? 0, services.deadline), 'deadline');
    throw deadline();
  };
  async function measured(role: ProviderError['role'], model: ModelSettings, run: () => Promise<TirionRun>) {
    const id = randomUUID();
    const started = services.now();
    const base = { role, ...model, started, elapsed: 0, tokens: null, blockedUntil: null, reason: null };
    await services.record(`call-started:${id}`, { ...base, status: 'started' });
    const invoked = services.now();
    let result;
    try { result = await run(); }
    catch (error) {
      if (!(error instanceof ModelInterruption)) throw error;
      if (error.kind === 'deadline') {
        await services.record(`call:${id}`, { ...base, status: 'deadline', reason: error.message });
        throw error;
      }
      if (error.kind === 'request') throw error;
      const elapsed = services.now() - invoked;
      const online = role === 'health' || error.kind === 'permission' || await services.connected();
      const reason = safeModelError(error.message);
      await services.record(`call:${id}`, { ...base, elapsed, status: online ? error.kind : 'offline', reason, blockedUntil: error.resetAt ?? null });
      services.raw({ ...(error.details ?? { code: null, stdout: '', stderr: '' }), time: new Date(services.now()).toISOString(), role, ...model });
      return { error, online };
    }
    await services.record(`call:${id}`, { ...base, elapsed: services.now() - invoked, status: result.status, tokens: result.reply.tokens });
    return { result };
  }
  async function wait() {
    if (!active) return;
    await waiting(async () => {
      while (active) {
        const { role, until, trigger, request, selected = models[active.role].primary } = active;
        const remaining = Math.min(until, services.deadline) - services.now();
        if (remaining > 0) await services.sleep(remaining);
        await checkDeadline();
        const probe = async () => {
          const timeLeft = services.deadline - services.now();
          if (timeLeft < (services.healthBudgetMs ?? 0)) {
            await services.sleep(timeLeft);
            await checkDeadline();
          }
          return measured('health', selected, () => services.health(selected));
        };
        let { error } = await probe();
        await checkDeadline();
        if (error?.kind === 'permission') ({ error } = await probe());
        await checkDeadline();
        if (!error || error.kind === 'permission') await end(services.now(), error ? 'permission' : 'healthy');
        else await pause(role, error.message, trigger, selected, request, error.resetAt);
      }
    });
  }
  const call: PlanCall = async (role, primary, run, forbidden, reset, context) => {
    const peer = models[role === 'writer' ? 'reviewer' : 'writer'];
    const alternate = models[role].fallback;
    const valid = alternate && !same(alternate.model, peer.primary.model) && !same(alternate.model, primary.model);
    let options = (valid ? [primary, alternate] : [primary]).filter(({ model }) => !same(model, forbidden));
    if (!options.length) throw new Error(`No independent ${role} model for this attempt.`);
    const request = context && `${services.scope ?? ''}:${context.id}`;
    let invoked = false;
    let retriedPermission = false;
    for (;;) {
      await wait();
      const afterHealth = recovered?.role === role && !recovered.trigger && recovered.request === request;
      if (afterHealth && recovered?.selected) {
        const selected = recovered.selected;
        options = options.filter(({ profile, model }) => profile === selected.profile && same(model, selected.model));
        if (!options.length) throw new Error(`Resume the paused ${role} call with its original model settings.`);
      }
      let last: { error: ModelInterruption; model: ModelSettings } | undefined;
      for (const model of options) {
        for (;;) {
          const invocation = { afterDeadline: false };
          const { result, error, online } = await measured(role, model, async () => {
            invocation.afterDeadline = services.now() >= services.deadline;
            if (invocation.afterDeadline) {
              if (invoked || graceUsed || afterHealth || role !== 'reviewer' || context?.readyAt === undefined ||
                  context.readyAt >= services.deadline || !services.claimGrace || !await services.claimGrace()) throw deadline();
              graceUsed = true;
            }
            invoked = true;
            return run(model);
          });
          if (result) {
            recovered = undefined;
            return { ...result, model: model.model };
          }
          await reset?.();
          if (error.kind === 'permission') {
            if (retriedPermission || services.now() >= services.deadline) { recovered = undefined; throw error; }
            retriedPermission = true;
            continue;
          }
          if (invocation.afterDeadline) {
            if (error.kind === 'timeout') throw error;
            throw new ModelInterruption('deadline', `Review failed after the deadline: ${safeModelError(error.message)}`, error.details, role);
          }
          if (error.kind === 'provider' && afterHealth) {
            const check = recovered?.healthPermission ? 'Provider health check was blocked' : 'Provider health check passed';
            recovered = undefined;
            throw new ModelInterruption('request', `${check}, but this call failed again: ${safeModelError(error.message)}`, error.details, role);
          }
          await checkDeadline();
          if (online) {
            if (error.kind === 'timeout') { recovered = undefined; throw error; }
            last = { error, model };
            break;
          }
          if (!await waiting(services.waitForNetwork)) throw deadline();
        }
      }
      if (last) await pause(role, last.error.message, undefined, last.model, request, last.error.resetAt);
    }
  };
  call.activeTime = () => services.now() - waitingMs;
  call.checkWriter = checkDeadline;
  return { call, pause, wait };
}
