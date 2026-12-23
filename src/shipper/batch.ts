import { openScoutJournal } from '../journal.js';
import { approvalId, shipInputs } from './prepare.js';
import type { shipAuthor } from './delivery.js';

export type Plan = Omit<ReturnType<typeof shipInputs>, 'labels' | 'leftOut'> & { date: string; author: typeof shipAuthor; ledgerHash: string;
  destination: string; configuration: string; labels?: Record<string, string> };

export async function nextBatch(stateDir: string, target: string, night: string, destination: string, skipped?: ReadonlySet<string>) {
  const attempted = new Set<string>();
  for (let number = 1; ; number++) {
    // Keep the original epoch for batch one so pre-upgrade interruptions still resume.
    const epoch = number === 1 ? night : `${night}-${String(number)}`;
    const journal = await openScoutJournal(stateDir, `ship:${target}`, epoch);
    let keepOpen = false;
    try {
      const plan = await journal.completedResult('plan') as Plan | undefined;
      if (!skipped?.has(epoch) && !await journal.completedResult('finished')) {
        keepOpen = true;
        return { number, epoch, journal, plan, attempted };
      }
      if (plan?.destination === destination) {
        for (const { proposals } of plan.files) for (const { key } of proposals) attempted.add(approvalId(plan.sha, key));
      }
    } finally { if (!keepOpen) journal.close(); }
  }
}
