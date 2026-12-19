import type { JsonValue } from '@future-agi/omega-core';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { activity, journalRecords, openScoutJournal, type ScoutJournal } from '../journal.js';
import { acquireLock } from '../scout/lock.js';
import { summarizeTime, timedRoles, type TimeSpent } from './time.js';
import { counted, nightDate } from '../scout/log.js';
import { trackNetwork } from './network.js';
import { backoff } from './limits.js';
import { safeModelError } from '../tirion.js';
import type { LoginLaunch } from './logins.js';

export const quarterHour = 15 * 60_000;
export type Shift = { date: string; start: number; deadline: number; roundSize: number; max: number | null; rehearsal?: boolean; timeSpent?: TimeSpent };
export type Phase = 'scout' | 'analyst' | 'hunt' | 'ship' | 'reporter';
export type Job = { phase: Phase; id: string; shift: Shift; limit: number };
export type PhaseResult = { started?: number; remaining?: number; sha?: string; batchIds?: string[]; note?: string };
export type NightOptions = { stateDir: string; target: string; duration: number; roundSize: number; max: number | null; rehearsal?: boolean };
export type NightServices = {
  now(): number; sleep(ms: number): Promise<void>;
  preflight(): Promise<void>;
  checkLogins: (launch: LoginLaunch, log: (message: string) => void) => Promise<void>;
  connected(timeoutMs?: number): Promise<boolean>;
  progress(job: Job): Promise<number>;
  execute: (job: Job) => Promise<PhaseResult>;
  log(date: string, message: string): void;
  heartbeat(date: string): Promise<() => Promise<void>>;
  monitor?: (date: string, probe: () => Promise<boolean>) => () => Promise<void>;
  afterStep?: (id: string) => void;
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

function phaseRunner(journal: ScoutJournal, services: NightServices, shift: Shift, network: Awaited<ReturnType<typeof trackNetwork>>) {
  const save = <T extends JsonValue>(id: string, action: () => T | Promise<T>) => nightStep(journal, id, action, services.afterStep);
  const log = (message: string) => { services.log(shift.date, message); };
  return async (phase: Phase, id: string = phase, limit = 0): Promise<PhaseResult | null> => {
    const completed = await journal.completedResult(id);
    if (completed !== undefined) return completed;
    const job = { phase, id, shift, limit };
    let streak = 0;
    for (let attempt = 1; ; attempt++) {
      const key = `${id}:attempt:${String(attempt)}`;
      const prior = await journal.completedResult(`${key}:failure`) as { streak: number; until: number } | undefined;
      const sleepUntil = async (until: number) => {
        const end = phase === 'reporter' ? until : Math.min(shift.deadline, until);
        if (end > services.now()) await services.sleep(end - services.now());
      };
      if (prior) { streak = prior.streak; if (streak >= 5) break; await sleepUntil(prior.until); continue; }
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
        await save(`${key}:failure`, () => {
          const reason = safeModelError(errorMessage(error));
          log(`${id} stopped: ${reason}${streak >= 5 ? '; giving up this phase' : `; retrying in ${String(delay / 1000)}s`}`);
          return { streak, until, reason, end: services.now() };
        });
        if (streak >= 5) break;
        await sleepUntil(until);
        continue;
      }
      return save(id, () => ({ ...result, phaseFinished: services.now() }));
    }
    return save(id, () => null);
  };
}

async function rounds(journal: ScoutJournal, services: NightServices, shift: Shift, phase: ReturnType<typeof phaseRunner>) {
  let started = 0;
  let stalled = 0;
  for (let round = 1; ; round++) {
    const id = String(round);
    const limit = Math.min(shift.roundSize, shift.max === null ? shift.roundSize : shift.max - started);
    const planned = await nightStep(journal, `round:${id}`, () => ({ hunt: services.now() < shift.deadline }), services.afterStep);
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
    if (hunted?.remaining !== undefined) { stalled = 0; continue; }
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
  const finished = new Set(records.filter((row) => row.stepId === 'finished' && row.status === 'succeeded').map((row) => row.epochId));
  return records.find((row) => row.stepId === 'start' && !finished.has(row.epochId))?.epochId ?? today;
}

export async function runNight(options: NightOptions, services: NightServices): Promise<'finished' | 'already finished' | 'report unavailable'> {
  mkdirSync(options.stateDir, { recursive: true });
  const release = acquireLock(join(options.stateDir, 'night-owner.sqlite'));
  try {
    const date = await activeDate(options, nightDate(services.now()));
    const journal = await openScoutJournal(options.stateDir, `night:${options.target}`, date);
    try {
      if (await journal.completedResult('finished')) return 'already finished';
      const previous = await journal.completedResult('start') as Shift | undefined;
      const frozen = previous && (await journalRecords(options.stateDir, `night-phase:${options.target}`, date))
        .some(({ stepId, status }) => stepId === 'report-log-frozen' && status === 'succeeded');
      const log = frozen ? (message: string) => { console.warn(message); } : (message: string) => { services.log(date, message); };
      if (!previous) await services.preflight();
      await services.checkLogins(previous ? { deadline: previous.deadline } : { duration: options.duration }, log);
      const shift: Shift = await nightStep(journal, 'start', () => {
        const start = services.now();
        return { date, start, deadline: start + options.duration, roundSize: options.roundSize, max: options.max, ...(options.rehearsal ? { rehearsal: true } : {}) };
      }, services.afterStep);
      const restart = previous && !frozen ? await restartMessage(options, shift, services.now()) : undefined;
      await nightStep(journal, 'announced', () => {
        services.log(date, `${shift.rehearsal ? 'Rehearsal: ' : ''}shift started; stop starting survivors at ${localClock.format(shift.deadline)} local time`);
        return true;
      }, services.afterStep);
      const network = await trackNetwork(journal, services, shift);
      const phase = phaseRunner(journal, services, shift, network);
      if (restart) await nightStep(journal, `restart:${randomUUID()}`, () => { services.log(date, restart); return restart; });
      const heartbeat = await services.heartbeat(date);
      const monitor = services.monitor?.(date, network.sample);
      try {
        try {
          await phase('scout');
          await phase('analyst');
          await rounds(journal, services, shift, phase);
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
        const report = await phase('reporter');
        await nightStep(journal, 'finished', () => true, services.afterStep);
        return report === null ? 'report unavailable' : 'finished';
      } finally { await heartbeat(); }
    } finally { journal.close(); }
  } finally { release(); }
}
