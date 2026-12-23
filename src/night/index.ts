import type { JsonValue } from '@future-agi/omega-core';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { activity, journalRecords, openScoutJournal, type ScoutJournal } from '../journal.js';
import { prepareEarlierStates } from '../earlier-states.js';
import { acquireLock } from '../scout/lock.js';
import { summarizeTime, timedRoles, type TimeSpent } from './time.js';
import { counted, nightDate, oneLine } from '../scout/log.js';
import { trackNetwork } from './network.js';
import { backoff } from './limits.js';
import { safeModelError } from '../tirion.js';
import type { LoginLaunch } from './logins.js';
import { remoteAttentionMarker, type AccountSignal } from './attention.js';

export const quarterHour = 15 * 60_000;
export type Shift = { date: string; start: number; deadline: number; roundSize: number; max: number | null; rehearsal?: boolean; timeSpent?: TimeSpent };
export type Phase = 'scout' | 'analyst' | 'hunt' | 'ship' | 'reporter';
export type Job = { phase: Phase; id: string; shift: Shift; limit: number; earlierCopies?: readonly string[] };
export type PhaseResult = { started?: number; remaining?: number; signInRetryAt?: number; sha?: string; batchIds?: string[]; note?: string };
export type NightOptions = { stateDir: string; target: string; duration: number; roundSize: number; max: number | null; rehearsal?: boolean;
  earlierStates?: readonly string[] };
export type NightServices = {
  now(): number; sleep(ms: number): Promise<void>;
  preflight(): Promise<void>;
  checkDisk?: () => string | null;
  checkLogMode?: (date: string) => void;
  checkLogins: (launch: LoginLaunch, log: (message: string) => void) => Promise<void>;
  connected(timeoutMs?: number): Promise<boolean>;
  progress(job: Job): Promise<number>;
  execute: (job: Job) => Promise<PhaseResult>;
  log(date: string, message: string): void;
  heartbeat(date: string): Promise<() => Promise<void>>;
  reportFailed?: (shift: Shift, reason: string) => Promise<void>;
  monitor?: (date: string, probe: () => Promise<boolean>) => () => Promise<void>;
  afterStep?: (id: string) => void;
  /** Roles that have no fallback model. */
  noFallback?: readonly string[];
};

export async function nightStep<T extends JsonValue>(journal: ScoutJournal, id: string, action: () => T | Promise<T>, after?: NightServices['afterStep']): Promise<T> {
  const [step] = (await journal.run([activity(id, async () => ({ result: await action() }))])).steps;
  if (step?.status !== 'succeeded') throw new Error(`${id}: ${step?.error ?? step?.status ?? 'missing result'}`);
  if (!step.replayed) after?.(id);
  return step.result as T;
}

export async function claimDeadlineReview(journal: ScoutJournal): Promise<boolean> {
  if (await journal.completedResult('deadline-review') !== undefined) return false;
  await nightStep(journal, 'deadline-review', () => true);
  return true;
}

const localClock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

async function restartMessage(options: NightOptions, shift: Shift, fallback: number) {
  const rows = (await Promise.all(['night', 'night-phase', 'scout', 'hunt', 'ship'].map((task) =>
    journalRecords(options.stateDir, `${task}:${options.target}`, task.startsWith('night') ? shift.date : undefined)))).flat()
    .filter(({ updatedAt }) => Date.parse(updatedAt) >= shift.start);
  const latest = rows.reduce((time, { updatedAt }) => Math.max(time, Date.parse(updatedAt)), shift.start);
  const kept = rows.filter(({ status, stepId }) => status === 'succeeded' && !/^(?:restart|time|call-started|network-wait):/.test(stepId)).length;
  return `restarted after the process stopped (last recorded activity ${localClock.format(Math.min(latest, fallback))}); ${String(kept)} finished steps kept, none redone`;
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Saved steps that alone do not show that the night moved forward. */
export const bookkeeping = /^(?:restart|time|call|call-started|plan-event|provider-pause|sign-in-check|connection|network-wait):/;

/** An error after the shift has started: running the night again resumes it. */
export class ShiftInterrupted extends Error {
  constructor(cause: unknown) { super(errorMessage(cause), { cause }); }
}

export const nightStartError = (error: unknown) => error instanceof Error && 'errcode' in error && error.errcode === 5
  ? 'A night shift is already running in this state directory.' : oneLine(errorMessage(error));

function phaseRunner(journal: ScoutJournal, services: NightServices, shift: Shift, network: Awaited<ReturnType<typeof trackNetwork>>, options: NightOptions,
  earlierCopies: readonly string[]) {
  const save = <T extends JsonValue>(id: string, action: () => T | Promise<T>) => nightStep(journal, id, action, services.afterStep);
  const log = (message: string) => { services.log(shift.date, message); };
  const pushAttention = async (id: string, reason?: string) => {
    const child = await openScoutJournal(options.stateDir, `night-phase:${options.target}`, shift.date);
    try {
      const signal: AccountSignal = { account: 'GitHub', scope: 'push-retries', time: services.now(), fix: reason ? {
        service: 'GitHub', title: 'Check the GitHub push', action: 'check the failed push and retry shipping', state: reason,
      } : null };
      await nightStep(child, `${remoteAttentionMarker}push-retries:${id}`, () => signal);
    } finally { child.close(); }
  };
  return async (phase: Phase, id: string = phase, limit = 0): Promise<PhaseResult | null> => {
    const completed = await journal.completedResult(id);
    if (completed !== undefined) return completed;
    const job = { phase, id, shift, limit, ...(earlierCopies.length ? { earlierCopies } : {}) };
    let streak = 0;
    // Without a scan there is nothing to hunt, so Scout keeps trying until the deadline.
    const givesUp = () => streak >= 5 && phase !== 'scout';
    let lastReason: string | undefined;
    for (let attempt = 1; ; attempt++) {
      const key = `${id}:attempt:${String(attempt)}`;
      const prior = await journal.completedResult(`${key}:failure`) as { streak: number; until: number; reason?: string } | undefined;
      const sleepUntil = async (until: number) => {
        const end = phase === 'reporter' ? until : Math.min(shift.deadline, until);
        if (end > services.now()) await services.sleep(end - services.now());
      };
      if (prior) { streak = prior.streak; lastReason = prior.reason; if (givesUp()) break; await sleepUntil(prior.until); continue; }
      if (phase !== 'reporter') {
        const canFinish = async () => network.online() && (phase === 'ship' && attempt === 1 ||
          phase === 'hunt' && await journal.completedResult(key) !== undefined);
        if (services.now() >= shift.deadline) {
          if (!await canFinish()) break;
        } else if (!await network.wait() && !await canFinish()) break;
        if (services.now() >= shift.deadline && !await canFinish()) break;
      }
      const before = await save(key, async () => ({ progress: await services.progress(job), start: services.now() }));
      // Older runs stored just the progress count at this checkpoint.
      const progress = typeof before === 'number' ? before : before.progress;
      let result: PhaseResult;
      try { result = await services.execute(job); }
      catch (error) {
        streak = await services.progress(job) > progress ? 0 : streak + 1;
        const delay = Math.min(300_000, 10_000 * 2 ** Math.min(5, attempt - 1));
        const until = services.now() + delay;
        const reason = safeModelError(errorMessage(error));
        lastReason = reason;
        const frozen = phase === 'reporter' && (await journalRecords(options.stateDir, `night-phase:${options.target}`, shift.date))
          .some(({ stepId, status }) => stepId === 'report-log-frozen' && status === 'succeeded');
        await save(`${key}:failure`, () => {
          const message = `${id} stopped: ${reason}${givesUp() ? '; giving up this phase' : `; retrying in ${String(delay / 1000)}s`}`;
          if (frozen) console.warn(message);
          else log(message);
          return { streak, until, reason, end: services.now() };
        });
        if (givesUp()) break;
        await sleepUntil(until);
        continue;
      }
      if (phase === 'ship') await pushAttention(id);
      const completedPhase = { ...result, phaseFinished: services.now() };
      if (phase !== 'reporter') return save(id, () => completedPhase);
      await saveAfterSeal(journal, id, completedPhase, services.afterStep);
      return completedPhase;
    }
    if (phase === 'ship' && lastReason?.includes('Remote Git push failed.')) await pushAttention(id, lastReason);
    return save(id, () => null);
  };
}

async function rounds(journal: ScoutJournal, services: NightServices, shift: Shift, phase: ReturnType<typeof phaseRunner>) {
  let started = 0;
  let stalled = 0;
  for (let round = 1; ; round++) {
    const id = String(round);
    const limit = Math.min(shift.roundSize, shift.max === null ? shift.roundSize : shift.max - started);
    const planned = await nightStep(journal, `round:${id}`, () => {
      if (services.now() >= shift.deadline) return { hunt: false };
      const problem = services.checkDisk?.();
      if (!problem) return { hunt: true };
      services.log(shift.date, problem);
      return { hunt: false, diskStop: true };
    }, services.afterStep);
    if (planned.diskStop) return;
    const hunted = planned.hunt ? await phase('hunt', `hunt:${id}`, limit) : null;
    if (hunted?.remaining === 0) {
      await nightStep(journal, 'exhausted', () => { services.log(shift.date, 'no survivors left to hunt'); return true; }, services.afterStep);
    }
    await phase('ship', `ship:${id}`);
    if (!planned.hunt || hunted?.remaining === 0) return;
    started += hunted?.started ?? 0;
    if (services.now() >= shift.deadline) {
      // Replay through the last planned round: a later Hunt may already have approvals to ship.
      if (!await journal.completedResult(`round:${String(round + 1)}`)) return;
      continue;
    }
    if (hunted?.remaining !== undefined) {
      stalled = 0;
      if (hunted.signInRetryAt !== undefined) {
        const until = Math.min(hunted.signInRetryAt, shift.deadline);
        if (until > services.now()) await services.sleep(until - services.now());
      }
      continue;
    }
    const delay = backoff(stalled++);
    const { until } = await nightStep(journal, `round:${id}:backoff`, async () => {
      const prefix = `hunt:${id}:attempt:`;
      const failures = (await journal.completedSteps()).filter((step) => step.startsWith(prefix) && step.endsWith(':failure'));
      const last = failures.reduce((a, b) => Number(a.slice(prefix.length, -8)) > Number(b.slice(prefix.length, -8)) ? a : b, '');
      const failure = last ? await journal.completedResult(last) as { reason: string } : undefined;
      const reason = hunted?.note ?? failure?.reason ?? 'Hunt did not complete';
      services.log(shift.date, `hunt:${id} gave up; shipped what was ready; next Hunt round in ${String(delay / 60_000)} min`);
      const start = services.now();
      return { start, until: Math.min(shift.deadline, start + delay), reason: `hunt:${id}: ${reason}` };
    }, services.afterStep);
    if (until > services.now()) await services.sleep(until - services.now());
    if (services.now() >= shift.deadline) return;
  }
}

async function activeDate(options: NightOptions, today: string) {
  const records = await journalRecords(options.stateDir, `night:${options.target}`);
  const starts = records.filter((row) => row.stepId === 'start' && row.status === 'succeeded');
  if (starts.some(({ result }) => Boolean((result as Shift).rehearsal) !== Boolean(options.rehearsal))) {
    throw new Error('Cannot reuse night state across rehearsal and official runs. Use a separate state directory.');
  }
  const finished = new Set(records.filter((row) => row.stepId === 'finished' && row.status === 'succeeded').map((row) => row.epochId));
  return starts.find((row) => !finished.has(row.epochId))?.epochId ?? today;
}

async function saveAfterSeal(journal: ScoutJournal, id: string, value: JsonValue, after?: NightServices['afterStep']) {
  const saved: string[] = [];
  try { await nightStep(journal, id, () => value, (step) => { saved.push(step); }); }
  catch (error) {
    // Bookkeeping must not change the exit status already recorded in the log.
    console.warn(`Could not save ${id} after sealing the night log: ${nightStartError(error)}`);
  }
  for (const step of saved) after?.(step);
}

async function reporterFailure(journal: ScoutJournal) {
  let lastAttempt = 0;
  let lastStep: string | undefined;
  for (const step of await journal.completedSteps()) {
    const match = /^reporter:attempt:(\d+):failure$/.exec(step);
    const attempt = Number(match?.[1]);
    if (attempt > lastAttempt) { lastAttempt = attempt; lastStep = step; }
  }
  const failure = lastStep ? await journal.completedResult(lastStep) as { reason?: string } | undefined : undefined;
  return failure?.reason || 'Reporter did not finish';
}

export async function runNight(options: NightOptions, services: NightServices): Promise<'finished' | 'already finished' | 'report unavailable'> {
  mkdirSync(options.stateDir, { recursive: true });
  const release = acquireLock(join(options.stateDir, 'night-owner.sqlite'));
  let started = false;
  try {
    const date = await activeDate(options, nightDate(services.now()));
    let logFrozen = false;
    const journal = await openScoutJournal(options.stateDir, `night:${options.target}`, date, (id) => {
      const message = `State journal busy while saving ${id}; retrying the write.`;
      if (logFrozen) console.warn(message);
      else services.log(date, message);
    });
    try {
      services.checkLogMode?.(date);
      if (await journal.completedResult('finished')) return 'already finished';
      const earlierCopies = await prepareEarlierStates(options.stateDir, options.earlierStates);
      const previous = await journal.completedResult('start') as Shift | undefined;
      started = previous !== undefined;
      // A crash after the final report failure must not append a restart or heartbeat after its footer.
      if (previous && await journal.completedResult('reporter') === null) {
        logFrozen = true;
        await services.reportFailed?.(previous, await reporterFailure(journal));
        await nightStep(journal, 'finished', () => true, services.afterStep);
        return 'report unavailable';
      }
      const frozen = previous && (await journalRecords(options.stateDir, `night-phase:${options.target}`, date))
        .some(({ stepId, status }) => stepId === 'report-log-frozen' && status === 'succeeded');
      logFrozen = Boolean(frozen);
      const log = frozen ? (message: string) => { console.warn(message); } : (message: string) => { services.log(date, message); };
      const priorDiskStop = await journal.completedResult('scout-disk-stop');
      const diskProblem = !priorDiskStop && await journal.completedResult('scout') === undefined ? services.checkDisk?.() : null;
      if (!diskProblem && !priorDiskStop) {
        if (!previous) await services.preflight();
        await services.checkLogins(previous ? { deadline: previous.deadline } : { duration: options.duration }, log);
      }
      const shift: Shift = await nightStep(journal, 'start', () => {
        const start = services.now();
        return { date, start, deadline: start + options.duration, roundSize: options.roundSize, max: options.max, ...(options.rehearsal ? { rehearsal: true } : {}) };
      }, services.afterStep);
      started = true;
      const restart = previous && !frozen ? await restartMessage(options, shift, services.now()) : undefined;
      await nightStep(journal, 'announced', () => {
        services.log(date, `${shift.rehearsal ? 'Rehearsal: ' : ''}shift started; stop starting survivors at ${localClock.format(shift.deadline)} local time`);
        const { noFallback = [] } = services;
        if (noFallback.length) {
          services.log(date, `no fallback model for the ${noFallback.join(' or the ')}; if ${noFallback.length > 1 ? 'either' : 'its'} plan runs out, the crew waits`);
        }
        return true;
      }, services.afterStep);
      const network = await trackNetwork(journal, services, shift);
      const phase = phaseRunner(journal, services, shift, network, options, earlierCopies);
      if (restart) await nightStep(journal, `restart:${randomUUID()}`, () => { services.log(date, restart); return restart; });
      const heartbeat = await services.heartbeat(date);
      const monitor = services.monitor?.(date, network.sample);
      let heartbeatStopped = false;
      try {
        try {
          if (diskProblem) await nightStep(journal, 'scout-disk-stop', () => { log(diskProblem); return diskProblem; });
          if (!priorDiskStop && !diskProblem) {
            await phase('scout');
            await phase('analyst');
            await rounds(journal, services, shift, phase);
          }
        } finally { await monitor?.(); }
        shift.timeSpent = await nightStep(journal, 'time-spent', async () => {
          const summary = await summarizeTime(options.stateDir, options.target, shift, services.now());
          if (!frozen) {
            for (const role of timedRoles) {
              const { count, minutes } = summary.roles[role];
              services.log(date, `${role} time: ${String(minutes)} min (${role === 'shipping' ? counted(count, 'delivery', 'deliveries') : counted(count, 'activity', 'activities')})`);
            }
            services.log(date, `paused: ${String(summary.pausedMinutes)} min; network wait: ${String(summary.networkWaitMinutes)} min`);
          }
          return summary;
        });
        // The Reporter may seal the readable log before the parent records this phase.
        logFrozen = true;
        const report = await phase('reporter');
        heartbeatStopped = true;
        await heartbeat();
        if (report === null) await services.reportFailed?.(shift, await reporterFailure(journal));
        await saveAfterSeal(journal, 'finished', true, services.afterStep);
        return report === null ? 'report unavailable' : 'finished';
      } finally { if (!heartbeatStopped) await heartbeat(); }
    } finally { journal.close(); }
  } catch (error) {
    if (started) throw new ShiftInterrupted(error);
    throw error;
  } finally { release(); }
}
