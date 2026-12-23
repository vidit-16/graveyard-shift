import { journalRecords } from '../journal.js';
import { bookkeeping, nightStartError, runNight, ShiftInterrupted, type NightOptions, type NightServices } from './index.js';

async function savedSteps({ stateDir, target }: NightOptions) {
  const rows = await Promise.all(['night', 'night-phase', 'scout', 'hunt', 'ship'].map((task) => journalRecords(stateDir, `${task}:${target}`)));
  return rows.flat().filter(({ status, stepId }) => status === 'succeeded' && !bookkeeping.test(stepId)).length;
}

/** Run the night, and resume it after an error once the shift has started. Stop after five failures in a row without a new saved step. */
export async function keepNightGoing(options: NightOptions, services: NightServices): ReturnType<typeof runNight> {
  let started = false;
  let saved = 0;
  let failures = 0;
  for (;;) {
    try {
      const status = await runNight(options, services);
      return started && status === 'already finished' ? 'finished' : status;
    } catch (error) {
      started ||= error instanceof ShiftInterrupted;
      if (!started) throw error;
      const before = saved;
      // The journal itself may be the problem. Then there is no new step to count.
      saved = await savedSteps(options).catch(() => before);
      failures = saved > before ? 0 : failures + 1;
      if (failures >= 5) throw error;
      console.error(`The night stopped on an error (${nightStartError(error)}); trying again in 30 seconds.`);
      await services.sleep(30_000);
    }
  }
}
