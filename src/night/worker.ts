import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { runAnalyst } from '../analyst/index.js';
import { loadCandidates, runHunt } from '../hunt/index.js';
import { journalRecords, openScoutJournal, type ScoutJournal } from '../journal.js';
import { recordModelCall } from '../ledger.js';
import { runReporter } from '../reporter/index.js';
import { createNightLog } from '../scout/log.js';
import { createRunner } from '../scout/runner.js';
import { runScout } from '../scout/index.js';
import { waitForLock } from '../scout/lock.js';
import { runShip } from '../shipper/index.js';
import { priorCoverage } from './coverage.js';
import { nightStep, type Job, type PhaseResult } from './index.js';
import { parseNightSettings, type NightSettings } from './settings.js';
import { planCalls, type ModelCall } from './limits.js';

async function configurePlan(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job) {
  const records = await journalRecords(settings.stateDir, `night-phase:${settings.name}`);
  const history = records.filter(({ status, stepId }) => status === 'succeeded' && stepId.startsWith('call:'));
  const log = createNightLog(cwd, job.shift.date, settings.name);
  settings.hunt.plan = planCalls(settings.plans, history.map(({ result }) => result as ModelCall), {
    now: Date.now, sleep: async (ms) => { await setTimeout(ms); }, async log(message) {
      await nightStep(journal, `plan-event:${randomUUID()}`, () => message);
      log.write('system', message);
    },
    async record(id, call) {
      await nightStep(journal, id, () => call);
      if (id.startsWith('call:')) recordModelCall(settings.stateDir, settings.name, job.shift.date, id, call);
    },
  });
}

async function huntRound(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job, sha: string) {
  const prefix = `${job.id}:admitted:`;
  const admitted = new Set((await journal.completedSteps()).filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)));
  const used = new Set((await journal.completedSteps()).filter((id) => id.includes(':admitted:')).map((id) => id.split(':admitted:')[1]));
  const prior = await priorCoverage(cwd, settings.ship, job.shift, journal);
  let remaining = 0;
  await runHunt(cwd, settings.hunt, job.limit, undefined, (items) => {
    remaining = items.filter(({ key }) => !used.has(key)).length;
  }, { night: job.shift.date, sha, excluded: prior.excluded, async admit(key) {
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
  if (job.phase === 'hunt' || job.phase === 'ship') await configurePlan(cwd, settings, journal, job);
  switch (job.phase) {
    case 'scout': {
      await runScout(cwd, settings.hunt, undefined, (head) => nightStep(journal, 'scout-commit', head));
      const { sha, batchIds } = loadCandidates(settings.stateDir, settings.name);
      return sha ? { sha, batchIds: batchIds ?? [] } : {};
    }
    case 'hunt': {
      const scout = await journal.completedResult('scout') as PhaseResult | undefined;
      return scout?.sha ? huntRound(cwd, settings, journal, job, scout.sha) : { note: 'No completed Scout scan to hunt.' };
    }
    case 'ship': {
      const prior = await priorCoverage(cwd, settings.ship, job.shift, journal);
      await runShip(cwd, settings.ship, { night: job.shift.date, agentSettings: () => settings.hunt, prior });
      return {};
    }
    case 'reporter': await runReporter(cwd, settings, journal, job.shift); return {};
    case 'analyst': {
      const scout = await journal.completedResult('scout') as PhaseResult | undefined;
      if (!scout?.sha) return { note: 'No completed Scout scan to rank.' };
      const { survivors } = loadCandidates(settings.stateDir, settings.name);
      const log = createNightLog(cwd, job.shift.date, settings.name);
      const result = await runAnalyst({ stateDir: settings.stateDir, target: settings.name, sha: scout.sha, items: survivors,
        packageDir: settings.target.packageDir, start: job.shift.start, runner: createRunner(settings.stateDir),
        ...(settings.sonarProject ? { project: settings.sonarProject } : {}), log: (message) => { log.write('analyst', message); } });
      return { note: result.note };
    }
  }
}

try {
  const cwd = process.cwd();
  const settings = parseNightSettings(process.env, cwd);
  const job = JSON.parse(process.argv[2] ?? '') as Job;
  // The orphan (if any) can finish, but another child cannot touch its phase state at the same time.
  const release = await waitForLock(join(settings.stateDir, 'night-child.sqlite'));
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
