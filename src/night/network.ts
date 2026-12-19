import { randomUUID } from 'node:crypto';
import type { ScoutJournal } from '../journal.js';
import { nightStep, type NightServices, type Shift } from './index.js';

export const networkInterval = 10_000;

export async function probeNetwork(repo: string, timeoutMs = 5000) {
  const url = URL.canParse(repo) ? new URL(repo) : null;
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') return true;
  try { await fetch(url.origin, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) }); return true; }
  catch { return false; }
}

export async function trackNetwork(journal: ScoutJournal, services: Pick<NightServices, 'now' | 'sleep' | 'connected' | 'log' | 'afterStep'>, shift: Shift) {
  let sequence = (await journal.completedSteps()).filter((id) => id.startsWith('connection:')).length;
  let online = sequence % 2 === 0;
  let pending: Promise<boolean> | undefined;
  function sample() {
    pending ??= (async () => {
      const left = shift.deadline - services.now();
      if (left <= 0) return online;
      const observed = await services.connected(Math.min(5000, Math.max(1, Math.ceil(left))));
      if (online !== observed) {
        const message = observed ? 'network restored' : 'network unavailable; waiting';
        await nightStep(journal, `connection:${String(sequence + 1)}`, () => {
          services.log(shift.date, message);
          return { time: services.now(), online: observed, message };
        }, services.afterStep);
        sequence++;
        online = observed;
      }
      return online;
    })().finally(() => { pending = undefined; });
    return pending;
  }
  const wait = async () => {
    let start: number | undefined;
    try {
      while (services.now() < shift.deadline) {
        if (await sample()) return services.now() < shift.deadline;
        start ??= services.now();
        const left = shift.deadline - services.now();
        if (left > 0) await services.sleep(Math.min(networkInterval, left));
      }
      return false;
    } finally {
      if (start !== undefined) {
        const span = { start, end: Math.min(shift.deadline, services.now()) };
        await nightStep(journal, `network-wait:${randomUUID()}`, () => span);
      }
    }
  };
  return { sample, wait, online: () => online };
}
