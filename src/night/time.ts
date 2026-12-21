import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { journalRecords, type ScoutJournal } from '../journal.js';
import { createNightLog, nightLabel } from '../scout/log.js';
import { pauseHistory } from './limits.js';
import { nightStep, type Shift } from './index.js';

export const timedRoles = ['writer', 'verifier', 'reviewer', 'shipping'] as const;
export type TimedRole = typeof timedRoles[number];
export type Timing = { role: TimedRole; keys: string[]; elapsedMs: number; delivery?: string };
export type TimeSpent = {
  roles: Record<TimedRole, { minutes: number; count: number }>;
  survivors: Record<string, Record<TimedRole, number>>;
  pausedMinutes: number;
  networkWaitMinutes: number;
};

export async function prepareNightFacts(cwd: string, target: string, journal: ScoutJournal, shift: Shift) {
  const { date, rehearsal, timeSpent } = shift;
  createNightLog(cwd, date, target, rehearsal);
  if (timeSpent) {
    const path = join(cwd, 'runs', `report-${nightLabel(date, target)}.facts.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify({ date, target, rehearsal: Boolean(rehearsal), timeSpent }, null, 2) + '\n');
    renameSync(`${path}.tmp`, path);
  }
  if (rehearsal) await nightStep(journal, 'plan-event:rehearsal', () => 'Rehearsal — not an official run.');
}

const minutes = (ms: number) => Math.round(ms / 600) / 100;
const blank = <T>(value: () => T) => Object.fromEntries(timedRoles.map((role) => [role, value()])) as Record<TimedRole, T>;

function unionMinutes(spans: { start: number; end: number }[]) {
  let elapsed = 0;
  let through = -Infinity;
  for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
    elapsed += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  return minutes(elapsed);
}

export async function summarizeTime(stateDir: string, target: string, shift: Shift, now: number): Promise<TimeSpent> {
  const [owner, phase] = await Promise.all([journalRecords(stateDir, `night:${target}`, shift.date),
    journalRecords(stateDir, `night-phase:${target}`, shift.date)]);
  const roles = blank(() => ({ minutes: 0, count: 0 }));
  const survivors = new Map<string, Record<TimedRole, number>>();
  const deliveries = new Set<string>();
  for (const { stepId, status, result } of phase) {
    if (status !== 'succeeded' || !stepId.startsWith('time:')) continue;
    const { role, keys, elapsedMs, delivery } = result as Timing;
    roles[role].minutes += elapsedMs;
    if (delivery) deliveries.add(delivery);
    else roles[role].count++;
    // A shared delivery is counted once globally; each included survivor gets its actual shared wall time.
    for (const key of new Set(keys)) {
      const total = survivors.get(key) ?? blank(() => 0);
      total[role] += elapsedMs;
      survivors.set(key, total);
    }
  }
  roles.shipping.count += deliveries.size;
  for (const role of timedRoles) {
    roles[role].minutes = minutes(roles[role].minutes);
    for (const total of survivors.values()) total[role] = minutes(total[role]);
  }
  const waits = [...owner, ...phase].flatMap(({ stepId, status, result }) => status === 'succeeded' && stepId.startsWith('network-wait:')
    ? [result as { start: number; end: number }] : []);
  const pauseEnd = Math.min(shift.deadline, now);
  const pauses = [...new Map(pauseHistory(phase).map((pause) => [pause.start, pause])).values()]
    .map(({ start, end }) => ({ start, end: end ?? pauseEnd }));
  return { roles, survivors: Object.fromEntries(survivors), pausedMinutes: unionMinutes(pauses), networkWaitMinutes: unionMinutes(waits) };
}
