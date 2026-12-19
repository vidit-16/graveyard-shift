import type { ScoutJournal } from '../journal.js';
import { nightStep, type NightServices, type Shift } from './index.js';

export const networkInterval = 10_000;

export async function trackNetwork(journal: ScoutJournal, services: NightServices, shift: Shift) {
  let sequence = (await journal.completedSteps()).filter((id) => id.startsWith('connection:')).length;
  let online = sequence % 2 === 0;
  let pending: Promise<boolean> | undefined;
  function sample() {
    pending ??= (async () => {
      const observed = await services.connected();
      if (online !== observed) {
        const message = observed ? 'network restored' : 'network unavailable; waiting';
        await nightStep(journal, `connection:${String(sequence + 1)}`, () => {
          services.log(shift.date, message);
          return message;
        }, services.afterStep);
        sequence++;
        online = observed;
      }
      return online;
    })().finally(() => { pending = undefined; });
    return pending;
  }
  const wait = async () => { while (!await sample()) await services.sleep(networkInterval); };
  return { sample, wait };
}
