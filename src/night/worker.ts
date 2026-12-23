import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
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
import { claimDeadlineReview, nightStep, type Job, type PhaseResult } from './index.js';
import { loadNightSettings, type NightSettings } from './settings.js';
import { pauseHistory, planCalls, signInDeferred } from './limits.js';
import { networkInterval, probeNetwork, trackNetwork } from './network.js';
import { checkModelHealth, ModelInterruption } from '../tirion.js';
import { roundQueue } from './queue.js';
import { settledSurvivors } from './settled.js';
import { prepareNightFacts, type Timing } from './time.js';
import { accountTracker, modelAttention, remoteAttention, remoteAttentionMarker, type AccountSignal, type RemoteAccount } from './attention.js';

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
  const signIns = pauseHistory(records, 'sign-in-check:');
  let sequence = history.length;
  let loginSequence = signIns.length;
  const log = createNightLog(cwd, job.shift.date, settings.name);
  const tracker = accountTracker(records);
  const observe = (signal: AccountSignal | undefined) => {
    const issue = signal && tracker.observe(signal);
    if (issue) log.write('system', `needs you: ${issue.action}`);
  };
  const network = await trackNetwork(journal, { now: Date.now, sleep, connected: (timeoutMs) => probeNetwork(settings.target.repo, timeoutMs),
    log: (_date, message) => { log.write('system', message); } }, job.shift);
  const plan = planCalls(settings.plans, history.at(-1), {
    now: Date.now, sleep, deadline: job.shift.deadline, scope: job.id, connected: network.sample, waitForNetwork: network.wait,
    async pause(state, message) {
      const id = state.account ? `sign-in-check:${String(++loginSequence)}` : `provider-pause:${String(++sequence)}`;
      await nightStep(journal, id, () => state);
      log.write('system', message);
    },
    deferSignIn: job.phase === 'hunt',
    healthBudgetMs: (tirionTimeout('health') + 15) * 1000,
    logPermission: (message) => { log.write('health', message); },
    health: (model, previousStop) => checkModelHealth(createRunner(settings.stateDir), settings.hunt.tirionBin, model,
      join(settings.stateDir, 'health', randomUUID()), { previousStop, logPermission: (role, message) => { log.write(role, message); } }),
    claimGrace: () => job.phase === 'hunt' ? claimDeadlineReview(journal) : Promise.resolve(false),
    raw(error) { appendFileSync(join(settings.stateDir, 'provider-errors.jsonl'), `${JSON.stringify(error)}\n`, { mode: 0o600 }); },
    async record(id, call) {
      await nightStep(journal, id, () => call);
      if (id.startsWith('call:')) {
        observe(modelAttention(call));
        recordModelCall(settings.stateDir, settings.name, job.shift.date, id, call);
      }
    },
  }, signIns);
  settings.hunt.plan = plan.call;
  const onAccess = async (service: RemoteAccount, operation: string, reason?: string) => {
    const signal = remoteAttention(service, operation, Date.now(), reason);
    if (!signal || (!signal.fix && operation !== 'access' && !tracker.issues.some(({ account, end }) => account === signal.account && end === null))) return;
    await nightStep(journal, `${remoteAttentionMarker}${randomUUID()}`, () => signal);
    observe(signal);
  };
  const recordTime = async (sample: Timing) => { await nightStep(journal, `time:${randomUUID()}`, () => sample); };
  return { ...plan, history, onAccess, recordTime };
}

async function huntRound(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job, sha: string) {
  const plan = await configurePlan(cwd, settings, journal, job);
  const queue = await roundQueue(journal, job, Date.now, plan);
  // Replay Hunt before waiting: its journal identifies the pending review, if any.
  const prior = await priorCoverage(cwd, settings.ship, job.shift, journal, settings.retryClosedPRs, undefined, job.earlierCopies);
  const settled = await settledSurvivors(cwd, settings, journal, job, sha, prior.excluded);
  const excluded = new Set([...prior.excluded, ...(settled?.skipped.map(({ key }) => key) ?? [])]);
  let unfinished: Unfinished[] = [];
  await runHunt(cwd, settings.hunt, job.limit, undefined, (items) => { unfinished = items; },
    { night: job.shift.date, sha, excluded, admit: queue.admit, priority: queue.priority,
      earlierCopies: job.earlierCopies ?? [], onResult: queue.onResult, queuedPermission: queue.queuedPermission, recordTime: plan.recordTime });
  const remaining = unfinished.filter(({ key }) => queue.eligible(key)).length;
  if (!remaining || Date.now() >= job.shift.deadline) {
    try { await plan.wait(); }
    catch (error) { if (!(error instanceof ModelInterruption && error.kind === 'deadline')) throw error; }
  }
  const next = plan.nextSignIn();
  const signInRetryAt = unfinished.some(({ error }) => error?.startsWith(signInDeferred)) && Number.isFinite(next) ? next : undefined;
  return { started: queue.started(), remaining, ...(signInRetryAt === undefined ? {} : { signInRetryAt }) };
}

async function execute(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job): Promise<PhaseResult> {
  switch (job.phase) {
    case 'scout': {
      for (let call = 1; ; call++) {
        await runScout(cwd, settings.hunt, undefined, (head) => nightStep(journal, 'scout-commit', head));
        const { sha, batchIds = [], failedBatches = [] } = loadCandidates(settings.stateDir, settings.name);
        // Each call scans only the batches that have not worked yet.
        if (failedBatches.length && call < 3 && Date.now() < job.shift.deadline) continue;
        if (failedBatches[0]) {
          const total = failedBatches.length + batchIds.length;
          if (!batchIds.length) throw new Error(`None of the ${String(total)} Scout batches could be scanned: ${failedBatches[0].error}`);
          createNightLog(cwd, job.shift.date, settings.name)
            .write('scout', `${String(failedBatches.length)} of ${String(total)} batches could not be scanned; their files are not covered tonight`);
        }
        return sha ? { sha, batchIds } : {};
      }
    }
    case 'hunt': {
      const scout = await journal.completedResult('scout') as PhaseResult | undefined;
      return scout?.sha ? huntRound(cwd, settings, journal, job, scout.sha) : { note: 'No completed Scout scan to hunt.' };
    }
    case 'ship': {
      const { onAccess, recordTime } = await configurePlan(cwd, settings, journal, job);
      const prior = await priorCoverage(cwd, settings.ship, job.shift, journal, settings.retryClosedPRs, undefined, job.earlierCopies);
      const deferred = new Set<string>();
      for (;;) {
        const before = deferred.size;
        await runShip(cwd, settings.ship, { night: job.shift.date, agentSettings: () => settings.hunt, prior,
          onAccess, recordTime, skipBatches: deferred, onDeferred: (epoch) => { deferred.add(epoch); } });
        if (deferred.size === before) break;
      }
      return {};
    }
    case 'reporter': {
      await prepareNightFacts(cwd, settings.name, journal, job.shift);
      await runReporter(cwd, settings, journal, job.shift);
      return {};
    }
    case 'analyst': {
      const scout = await journal.completedResult('scout') as PhaseResult | undefined;
      if (!scout?.sha) return { note: 'No completed Scout scan to rank.' };
      const { survivors } = loadCandidates(settings.stateDir, settings.name);
      const log = createNightLog(cwd, job.shift.date, settings.name);
      const result = await runAnalyst({ stateDir: settings.stateDir, target: settings.name, sha: scout.sha, items: survivors,
        packageDir: settings.target.packageDir, rehearsal: job.shift.rehearsal ?? false, start: job.shift.start, runner: createRunner(settings.stateDir),
        ...(settings.sonarProject ? { project: settings.sonarProject } : {}), log: (message) => { log.write('analyst', message); } });
      return { note: result.note };
    }
  }
}

try {
  const cwd = process.cwd();
  const settings = loadNightSettings(cwd, undefined, { phaseWorker: true });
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
