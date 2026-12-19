import { join } from 'node:path';
import { runHunt } from '../hunt/index.js';
import { openScoutJournal, type ScoutJournal } from '../journal.js';
import { runScout } from '../scout/index.js';
import { waitForLock } from '../scout/lock.js';
import { runShip } from '../shipper/index.js';
import { nightStep, type Job, type PhaseResult } from './index.js';
import { parseNightSettings, type NightSettings } from './settings.js';

async function huntRound(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job) {
  const prefix = `${job.id}:admitted:`;
  const admitted = new Set((await journal.completedSteps()).filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)));
  const used = new Set((await journal.completedSteps()).filter((id) => id.includes(':admitted:')).map((id) => id.split(':admitted:')[1]));
  let remaining = 0;
  await runHunt(cwd, settings.hunt, job.limit, undefined, (items) => {
    remaining = items.filter(({ key }) => !used.has(key)).length;
  }, { night: job.shift.date, async admit(key) {
    if (admitted.has(key)) return true;
    if (used.has(key) || admitted.size >= job.limit || Date.now() >= job.shift.deadline) return false;
    await nightStep(journal, `${prefix}${key}`, () => true);
    admitted.add(key);
    used.add(key);
    return true;
  } });
  return { started: admitted.size, remaining };
}

async function execute(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job): Promise<PhaseResult> {
  switch (job.phase) {
    case 'scout': await runScout(cwd, settings.hunt); return {};
    case 'hunt': return await journal.completedResult('scout') === undefined ? { started: 0, remaining: 0 } : huntRound(cwd, settings, journal, job);
    case 'ship': await runShip(cwd, settings.ship, { night: job.shift.date }); return {};
    case 'analyst': case 'reporter': return {};
  }
}

try {
  const cwd = process.cwd();
  const settings = parseNightSettings(process.env, cwd);
  const job = JSON.parse(process.argv[2] ?? '') as Job;
  // The orphan (if any) can finish, but another child cannot touch its phase state at the same time.
  const release = await waitForLock(join(settings.stateDir, `night-${settings.name}-child.sqlite`));
  try {
    process.kill(Number(process.argv[3]), 0);
    const journal = await openScoutJournal(settings.stateDir, `night-phase:${settings.name}`, job.shift.date);
    try {
      // Run nested activities outside the wrapper so a crash replays their steps, not their effects.
      if (await journal.completedResult(job.id) === undefined) {
        const result = await execute(cwd, settings, journal, job);
        await nightStep(journal, job.id, () => result);
      }
    } finally { journal.close(); }
  } finally { release(); }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof Error && 'exitCode' in error && error.exitCode === 75 ? 75 : 1;
}
