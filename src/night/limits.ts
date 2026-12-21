import { randomUUID } from 'node:crypto';
import type { JsonObject } from '@future-agi/omega-core';
import { ConfigError, type ModelSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import { ModelInterruption, redactSignInFile, safeModelError, type PlanCall, type TirionErrorDetails, type TirionRun } from '../tirion.js';
import { oneLine } from '../scout/log.js';
import { humanFix, type ReviewWork } from './attention.js';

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
  status: string; tokens: JsonObject | null; blockedUntil: number | null; reason: string | null; review?: ReviewWork; permissionRetry?: string };
export type ProviderError = TirionErrorDetails & ModelSettings & { time: string; role: PlanRole | 'health' };
export type Pause = { start: number; step: number; until: number; reason: string; role: PlanRole; end: number | null;
  account?: string; trigger?: string; selected?: ModelSettings; request?: string; recovered?: boolean; healthPermission?: boolean; review?: ReviewWork };
export type PlanServices = {
  now: () => number; sleep: (ms: number) => Promise<void>; deadline: number;
  connected: () => Promise<boolean>; waitForNetwork: () => Promise<boolean>;
  record: (id: string, call: ModelCall) => Promise<void>;
  pause: (state: Pause, message: string) => Promise<void>;
  raw: (error: ProviderError) => void;
  health: (model: ModelSettings, previousStop?: string) => Promise<TirionRun>;
  logPermission?: (message: string) => void;
  claimGrace?: () => Promise<boolean>;
  scope?: string;
  healthBudgetMs?: number;
  deferSignIn?: boolean;
};
export const signInDeferred = 'Waiting for sign-in: ';
const same = (a: string, b?: string) => a.toLowerCase() === b?.toLowerCase();
const minutes = [5, 10, 20, 30];
export const backoff = (step: number) => (minutes[Math.min(step, minutes.length - 1)] ?? 30) * 60_000;

export function pauseHistory(rows: readonly { stepId: string; status: string; result?: unknown }[], prefix = 'provider-pause:'): Pause[] {
  return rows.filter(({ stepId, status }) => stepId.startsWith(prefix) && status === 'succeeded')
    .sort((a, b) => Number(a.stepId.slice(prefix.length)) - Number(b.stepId.slice(prefix.length)))
    .map(({ result }) => result as Pause);
}

export const pauseEnd = (pause: Pause, end: number, continuation: string) =>
  `pause ended after ${String(Math.round((end - pause.start) / 60_000))} min, ${continuation}`;

export function planCalls(models: PlanModels, initial: Pause | undefined, services: PlanServices, accounts: Pause[] = []) {
  let active = initial?.end === null ? initial : undefined;
  const signIns = new Map<string, Pause>();
  const setPause = (state: Pause) => {
    if (!state.account) active = state.end === null ? state : undefined;
    else if (state.end === null) signIns.set(state.account, state);
    else signIns.delete(state.account);
  };
  for (const state of accounts) setPause(state);
  const getPause = (account?: string) => account ? signIns.get(account) : active;
  let recovered = initial?.recovered ? initial : undefined;
  let waitingMs = 0;
  let graceUsed = false;
  async function waiting<T>(action: () => Promise<T>) {
    const start = services.now();
    try { return await action(); } finally { waitingMs += services.now() - start; }
  }
  async function pause(role: PlanRole, reason: string, trigger?: string, selected?: ModelSettings, request?: string, resetAt?: number | null, review?: ReviewWork, account?: string) {
    const now = services.now();
    const previous = getPause(account);
    const step = previous ? previous.step + 1 : 0;
    const delay = Math.max(backoff(step), (resetAt ?? now) - now);
    const line = oneLine(safeModelError(reason));
    const error = line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
    const state: Pause = { start: previous?.start ?? now, step, until: now + delay, reason: error, role, end: null,
      ...(trigger ? { trigger } : {}), ...(selected ? { selected } : {}), ...(request ? { request } : {}),
      ...(review ? { review } : {}), ...(account ? { account } : {}) };
    const message = account ? `sign-in needed for ${account}: ${error}` : previous ? `still paused: ${error}` : `paused: ${role} provider failed (${error})`;
    await services.pause(state, `${message}; next try in ${String(Math.ceil(delay / 60_000))} min`);
    setPause(state);
  }
  async function end(when: number, outcome: 'healthy' | 'permission' | 'deadline', account?: string) {
    const previous = getPause(account);
    if (!previous) return;
    const state = { ...previous, end: when, ...(outcome === 'deadline' ? {} : { recovered: true }),
      ...(outcome === 'permission' ? { healthPermission: true } : {}) };
    const continuation = outcome === 'healthy' ? 'provider health check passed, carrying on'
      : outcome === 'permission' ? 'health check stopped on permissions' : 'night deadline reached';
    await services.pause(state, account ? `${account} sign-in check: ${outcome === 'healthy' ? 'passed, carrying on' : continuation}` : pauseEnd(previous, when, continuation));
    recovered = state.recovered ? state : undefined;
    setPause(state);
  }
  const deadline = (reason = 'night deadline reached') => new ModelInterruption('deadline', reason);
  async function claimGrace() {
    if (graceUsed || !services.claimGrace || !await services.claimGrace()) return false;
    graceUsed = true;
    return true;
  }
  const checkDeadline = async () => {
    if (services.now() < services.deadline) return;
    await end(Math.max(active?.start ?? 0, services.deadline), 'deadline');
    throw deadline();
  };
  async function measured(role: ProviderError['role'], model: ModelSettings, run: () => Promise<TirionRun>, review?: ReviewWork, permissionRetry?: string) {
    const id = randomUUID();
    const started = services.now();
    const base = { role, ...model, started, elapsed: 0, tokens: null, blockedUntil: null, reason: null,
      ...(review ? { review } : {}), ...(permissionRetry ? { permissionRetry } : {}) };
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
      const reason = safeModelError(error.message);
      const online = role === 'health' || error.kind === 'permission' ||
        (error.kind === 'provider' && Boolean(humanFix(reason))) || await services.connected();
      await services.record(`call:${id}`, { ...base, elapsed, status: online ? error.kind : 'offline', reason, blockedUntil: error.resetAt ?? null });
      const { code, stdout, stderr } = error.details ?? { code: null, stdout: '', stderr: '' };
      services.raw({ code, stdout: redactSignInFile(stdout), stderr: redactSignInFile(stderr), time: new Date(services.now()).toISOString(), role, ...model });
      return { error, online };
    }
    await services.record(`call:${id}`, { ...base, elapsed: services.now() - invoked, status: result.status, tokens: result.reply.tokens });
    return { result };
  }
  async function wait(finalReviewer = false, account?: string, once = false): Promise<boolean> {
    if (!getPause(account)) return false;
    return waiting(async () => {
      for (let current = getPause(account); current; current = getPause(account)) {
        const { role, until, trigger, request, review, selected = models[current.role].primary } = current;
        const remaining = Math.min(until, services.deadline) - services.now();
        if (remaining > 0) await services.sleep(remaining);
        const waitForBudget = async () => {
          const timeLeft = services.deadline - services.now();
          if (timeLeft > 0 && timeLeft < (services.healthBudgetMs ?? 0)) await services.sleep(timeLeft);
        };
        const probe = (previousStop?: string) => measured('health', selected,
          () => previousStop ? services.health(selected, previousStop) : services.health(selected), review, previousStop);
        const atDeadline = async () => {
          if (!finalReviewer || role !== 'reviewer' || !await claimGrace()) {
            await end(services.deadline, 'deadline', account);
            throw deadline();
          }
          // Spend the same durable slot before either external call. A restart can replay a saved verdict, not either call.
          const { error } = await probe();
          if (!error) { await end(services.now(), 'healthy', account); return true; }
          await end(services.deadline, 'deadline', account);
          throw deadline(`Reviewer still unavailable at the deadline: ${safeModelError(error.message)}`);
        };
        await waitForBudget();
        if (services.now() >= services.deadline) return atDeadline();
        let { error } = await probe();
        if (error?.kind === 'permission' && services.now() < services.deadline) {
          await waitForBudget();
          if (services.now() >= services.deadline) return atDeadline();
          services.logPermission?.(`retrying once after a permission stop: ${error.message}`);
          ({ error } = await probe(error.message));
        }
        if (services.now() >= services.deadline) {
          // If an ordinary probe crossed the deadline, use its answer rather than sending another one.
          if (!error && finalReviewer && role === 'reviewer' && await claimGrace()) {
            await end(services.now(), 'healthy', account);
            return true;
          }
          await end(services.deadline, 'deadline', account);
          throw deadline();
        }
        if (!error || error.kind === 'permission') await end(services.now(), error ? 'permission' : 'healthy', account);
        else {
          await pause(role, error.message, trigger, selected, request, account ? null : error.resetAt, review, account);
          if (once || (account && services.deferSignIn)) return false;
        }
      }
      return false;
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
    let retriedPermission = Boolean(context?.previousStop);
    let remind = context?.previousStop;
    for (;;) {
      const reviewReady = role === 'reviewer' && context?.readyAt !== undefined && context.readyAt < services.deadline;
      const canFinishReview = (state: Pause | undefined) => reviewReady && (state?.account !== undefined || !state?.request || state.request === request) &&
        (!state?.selected || options.some(({ profile, model }) => same(profile, state.selected?.profile) && same(model, state.selected?.model)));
      const available = () => options.filter(({ profile }) => !signIns.has(profile.toLowerCase()));
      let finalReview = await wait(canFinishReview(active));
      if (!available().length) {
        const blocked = options.map(({ profile }) => signIns.get(profile.toLowerCase()))
          .sort((a, b) => (a?.until ?? Infinity) - (b?.until ?? Infinity))[0];
        if (blocked?.account) {
          if (services.deferSignIn && blocked.until > services.now() && blocked.until < services.deadline) {
            throw new ModelInterruption('request', `${signInDeferred}${blocked.reason}`, undefined, role, null, blocked.selected);
          }
          finalReview = await wait(canFinishReview(blocked), blocked.account);
        }
      } else if (!finalReview && services.now() + (services.healthBudgetMs ?? 0) < services.deadline) {
        // Recheck a signed-out primary when due without making a working fallback wait through back-off.
        const due = options.map(({ profile }) => signIns.get(profile.toLowerCase()))
          .find((state) => state && state.until <= services.now());
        if (due?.account) await wait(false, due.account, true);
      }
      const afterHealth = recovered?.role === role && !recovered.trigger && recovered.request === request;
      if ((afterHealth || finalReview) && recovered?.selected) {
        const selected = recovered.selected;
        options = options.filter(({ profile, model }) => profile === selected.profile && same(model, selected.model));
        if (!options.length) throw new Error(`Resume the paused ${role} call with its original model settings.`);
      }
      let last: { error: ModelInterruption; model: ModelSettings } | undefined;
      for (const model of options) {
        if (signIns.has(model.profile.toLowerCase())) continue;
        for (;;) {
          const invocation = { afterDeadline: false };
          const { result, error, online } = await measured(role, model, async () => {
            invocation.afterDeadline = services.now() >= services.deadline;
            if (invocation.afterDeadline) {
              if (!finalReview && (invoked || afterHealth || !reviewReady || !await claimGrace())) {
                throw deadline(remind ? `${remind}; no time left to try again` : undefined);
              }
            }
            invoked = true;
            const permissionRetry = remind;
            remind = undefined;
            return permissionRetry ? run(model, permissionRetry) : run(model);
          }, context?.review, remind && !context?.previousStop ? remind : undefined);
          if (result) {
            recovered = undefined;
            return { ...result, model: model.model };
          }
          await reset?.();
          if (error.kind === 'permission') {
            if (retriedPermission || services.now() >= services.deadline) { recovered = undefined; throw error; }
            retriedPermission = true;
            remind = error.message;
            continue;
          }
          if (invocation.afterDeadline) {
            if (error.kind === 'timeout') throw error;
            throw new ModelInterruption('deadline', `Review failed after the deadline: ${safeModelError(error.message)}`, error.details, role);
          }
          const fix = error.kind === 'provider' ? humanFix(error.message) : undefined;
          if (fix?.service === 'Claude' || fix?.service === 'ChatGPT') {
            await pause(role, error.message, undefined, model, request, null, context?.review, model.profile.toLowerCase());
            if (afterHealth) {
              recovered = undefined;
              throw new ModelInterruption('request', `${signInDeferred}${safeModelError(error.message)}`, error.details, role, null, model);
            }
            break;
          }
          if (error.kind === 'provider' && afterHealth) {
            const check = recovered?.account ? 'Sign-in check ended' : recovered?.healthPermission ? 'Provider health check was blocked' : 'Provider health check passed';
            recovered = undefined;
            throw new ModelInterruption('request', `${check}, but this call failed again: ${safeModelError(error.message)}`, error.details, role);
          }
          // Preserve the verdict of a call already in flight, even if its normal timeout
          // falls after cutoff. Only another invocation is subject to the deadline.
          if (error.kind === 'timeout' && (online || services.now() >= services.deadline)) { recovered = undefined; throw error; }
          await checkDeadline();
          if (online) {
            last = { error, model };
            break;
          }
          if (!await waiting(services.waitForNetwork)) throw deadline();
        }
      }
      if (last) await pause(role, last.error.message, undefined, last.model, request, last.error.resetAt, context?.review);
    }
  };
  call.hasTime = () => services.now() < services.deadline;
  call.activeTime = () => services.now() - waitingMs;
  call.checkWriter = async () => { await wait(); await checkDeadline(); };
  return { call, pause, wait: async () => { await wait(); },
    nextSignIn: () => [...signIns.values()].reduce((next, { until }) => Math.min(next, until), Infinity) };
}
