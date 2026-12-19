import type { ModelSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import type { HuntOptions } from '../hunt/index.js';
import type { ScoutJournal } from '../journal.js';
import { ModelInterruption } from '../tirion.js';
import { nightStep, type Job } from './index.js';
import type { Pause } from './limits.js';

export type SurvivorResult = { index: number; key: string; kind: Parameters<NonNullable<HuntOptions['onResult']>>[1]; reason: string | null;
  role: PlanRole | null; detail: string | null; retryLimit?: number; selected?: ModelSettings };
export const admissionMarker = ':admitted:';
export const resultMarker = ':survivor-result:';

export async function roundQueue(journal: ScoutJournal, job: Job, now: () => number, plan: {
  history: Pause[]; pause: (role: PlanRole, reason: string, trigger: string, selected?: ModelSettings) => Promise<void>; wait: () => Promise<void>;
}) {
  const steps = await journal.completedSteps();
  const used = new Map<string, number>();
  const admitted = new Set<string>();
  const carried = new Set<string>();
  for (const id of steps) {
    const marker = id.indexOf(admissionMarker);
    if (marker < 0) continue;
    const key = id.slice(marker + admissionMarker.length);
    used.set(key, (used.get(key) ?? 0) + 1);
    if (id.slice(0, marker) === job.id) admitted.add(key);
    else carried.add(key);
  }
  const results = new Set<string>();
  const events: { id: string; event: SurvivorResult }[] = [];
  for (const id of steps) {
    const marker = id.indexOf(resultMarker);
    if (marker < 0) continue;
    if (id.slice(0, marker) === job.id) results.add(id.slice(marker + resultMarker.length));
    const event = await journal.completedResult(id) as SurvivorResult;
    events.push({ id, event });
  }
  events.sort((a, b) => a.event.index - b.event.index);
  let started = [...admitted].filter((key) => !carried.has(key)).length;
  const escalated = new Set(plan.history.flatMap(({ trigger }) => trigger ? [trigger] : []));
  const streak: string[] = [];
  async function escalate(id: string, event: SurvivorResult) {
    if (event.kind !== 'timeout') { streak.length = 0; return; }
    streak.push(event.key);
    if (streak.length > 3) streak.shift();
    if (new Set(streak).size !== 3) return;
    streak.length = 0;
    if (escalated.has(id) || now() >= job.shift.deadline) return;
    const reason = `three consecutive timeouts on different survivors: ${event.detail ?? 'timed out'}`;
    if (event.selected) await plan.pause(event.role ?? 'writer', reason, id, event.selected);
    else await plan.pause(event.role ?? 'writer', reason, id);
    escalated.add(id);
    try { await plan.wait(); }
    catch (error) { if (!(error instanceof ModelInterruption && error.kind === 'deadline')) throw error; }
  }
  const retryLimits = new Map<string, number>();
  for (const { id, event } of events) {
    if (event.retryLimit !== undefined) retryLimits.set(event.key, event.retryLimit);
    await escalate(id, event);
  }
  const canStartNew = () => job.shift.max === null || used.size < job.shift.max;
  const eligible = (key: string) => used.has(key) ? (used.get(key) ?? 0) < (retryLimits.get(key) ?? 3) : canStartNew();
  const onResult: NonNullable<HuntOptions['onResult']> = async (key, kind, reason, role, detail, selected) => {
    if (!admitted.has(key) || results.has(key)) return;
    const id = `${job.id}${resultMarker}${key}`;
    const retryLimit = kind === 'request' ? Math.min(retryLimits.get(key) ?? 3, (used.get(key) ?? 0) + 1) : undefined;
    const event: SurvivorResult = { index: events.length, key, kind, reason: reason ?? null, role: role ?? null, detail: detail ?? null,
      ...(retryLimit === undefined ? {} : { retryLimit }), ...(selected ? { selected } : {}) };
    if (retryLimit !== undefined) retryLimits.set(key, retryLimit);
    await nightStep(journal, id, () => event);
    events.push({ id, event });
    results.add(key);
    await escalate(id, event);
  };
  return {
    started: () => started, eligible, onResult,
    priority: (key: string) => admitted.has(key) && !results.has(key) ? -1 : Number(carried.has(key)),
    admit: async (key: string) => {
      if (results.has(key)) return false;
      if (admitted.has(key)) return true;
      if (now() >= job.shift.deadline) return false;
      if (admitted.size >= job.shift.roundSize || !eligible(key) || (!used.has(key) && started >= job.limit)) return false;
      await nightStep(journal, `${job.id}${admissionMarker}${key}`, () => true);
      admitted.add(key);
      const count = used.get(key) ?? 0;
      if (!count) started++;
      used.set(key, count + 1);
      return true;
    },
  };
}
