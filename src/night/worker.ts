import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { tirionTimeout } from '../crew.js';
import { runAnalyst } from '../analyst/index.js';
import { loadCandidates, runHunt, type Unfinished } from '../hunt/index.js';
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
import { loadNightSettings, type NightSettings } from './settings.js';
import { pauseHistory, planCalls } from './limits.js';
import { networkInterval, probeNetwork, trackNetwork } from './network.js';
import { callTirion, ModelInterruption } from '../tirion.js';
import { roundQueue } from './queue.js';

const checkParent = () => process.kill(Number(process.argv[3]), 0);

// A detached phase must release its locks promptly if its owner dies during a wait.
async function sleep(ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    checkParent();
    const remaining = until - Date.now();
    if (remaining <= 0) return;
    await setTimeout(Math.min(networkInterval, remaining));
  }
}

async function configurePlan(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job) {
  const records = await journalRecords(settings.stateDir, `night-phase:${settings.name}`, job.shift.date);
  const history = pauseHistory(records);
  let sequence = history.length;
  const log = createNightLog(cwd, job.shift.date, settings.name);
  const network = await trackNetwork(journal, { now: Date.now, sleep, connected: (timeoutMs) => probeNetwork(settings.target.repo, timeoutMs),
    log: (_date, message) => { log.write('system', message); } }, job.shift);
  const plan = planCalls(settings.plans, history.at(-1), {
    now: Date.now, sleep, deadline: job.shift.deadline, scope: job.id, connected: network.sample, waitForNetwork: network.wait,
    async pause(state, message) {
      await nightStep(journal, `provider-pause:${String(++sequence)}`, () => state);
      log.write('system', message);
    },
    healthBudgetMs: (tirionTimeout('health') + 15) * 1000,
    async health(model) {
      const input = mkdtempSync(join(tmpdir(), 'gs-health-'));
      try {
        const result = await callTirion(createRunner(settings.stateDir), settings.hunt.tirionBin, 'health', model, 'low', input,
          join(settings.stateDir, 'health', randomUUID()), 'Reply with the word ok.');
        if (result.status !== 'completed' || result.reply.answer?.trim().toLowerCase() !== 'ok') {
          throw new ModelInterruption('provider', 'Provider health check did not reply with ok.');
        }
        return result;
      } finally { rmSync(input, { recursive: true, force: true }); }
    },
    async claimGrace() {
      if (job.phase !== 'hunt' || await journal.completedResult('deadline-review') !== undefined) return false;
      await nightStep(journal, 'deadline-review', () => true);
      return true;
    },
    raw(error) { appendFileSync(join(settings.stateDir, 'provider-errors.jsonl'), `${JSON.stringify(error)}\n`, { mode: 0o600 }); },
    async record(id, call) {
      await nightStep(journal, id, () => call);
      if (id.startsWith('call:')) recordModelCall(settings.stateDir, settings.name, job.shift.date, id, call);
    },
  });
  settings.hunt.plan = plan.call;
  return { ...plan, history };
}

async function huntRound(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job, sha: string) {
  const plan = await configurePlan(cwd, settings, journal, job);
  const queue = await roundQueue(journal, job, Date.now, plan);
  try { await plan.wait(); }
  catch (error) {
    if (error instanceof ModelInterruption && error.kind === 'deadline') return { started: queue.started() };
    throw error;
  }
  const prior = await priorCoverage(cwd, settings.ship, job.shift, journal);
  let unfinished: Unfinished[] = [];
  await runHunt(cwd, settings.hunt, job.limit, undefined, (items) => { unfinished = items; },
    { night: job.shift.date, sha, excluded: prior.excluded, admit: queue.admit, priority: queue.priority, onResult: queue.onResult });
  try { await plan.wait(); }
  catch (error) { if (!(error instanceof ModelInterruption && error.kind === 'deadline')) throw error; }
  return { started: queue.started(), remaining: unfinished.filter(({ key }) => queue.eligible(key)).length };
}

async function execute(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job): Promise<PhaseResult> {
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
      await configurePlan(cwd, settings, journal, job);
      const prior = await priorCoverage(cwd, settings.ship, job.shift, journal);
      const deferred = new Set<string>();
      for (;;) {
        const before = deferred.size;
        await runShip(cwd, settings.ship, { night: job.shift.date, agentSettings: () => settings.hunt, prior,
          skipBatches: deferred, onDeferred: (epoch) => { deferred.add(epoch); } });
        if (deferred.size === before) break;
      }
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
  const settings = loadNightSettings(cwd);
  const job = JSON.parse(process.argv[2] ?? '') as Job;
  // The orphan (if any) can finish, but another child cannot touch its phase state at the same time.
  const release = await waitForLock(join(settings.stateDir, 'night-child.sqlite'));
  try {
    checkParent();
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
