import { spawn } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { collectEvidence } from '../reporter/facts.js';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { journalRecords } from '../journal.js';
import type { Outcome } from '../hunt/results.js';
import { commandInvocation } from '../scout/command.js';
import { closed, stopTree } from '../scout/processes.js';
import { waitForLock } from '../scout/lock.js';
import { assertNightLogMode, counted, createNightLog, finishNightLog, nightLogLock, oneLine } from '../scout/log.js';
import { createRunner } from '../scout/runner.js';
import { checkModelHealth } from '../tirion.js';
import type { ShipResult } from '../shipper/index.js';
import { bookkeeping, quarterHour, type Job, type NightServices, type PhaseResult } from './index.js';
import { unattendedEnv, type NightSettings } from './settings.js';
import { networkInterval, probeNetwork } from './network.js';
import { pauseHistory } from './limits.js';
import { checkLogins, claudeCredentialsPath } from './logins.js';

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Starts watching a command that can be stopped, and returns how to end the watch. */
type Watch = (stop: (reason: Error) => void) => () => void;

async function command(file: string, args: string[], cwd: string, timeout?: number, verbatim = false, watch?: Watch): Promise<void> {
  // Only the trusted phase worker needs delivery settings, not preflight executables.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GS_(?:DISCORD_WEBHOOK|EARLIER_STATES)$/i.test(key) &&
    (timeout === undefined || !/^(?:GS_(?:GITHUB|SONAR)_TOKEN|GITHUB_TOKEN|GH_TOKEN|SONAR_TOKEN)$/i.test(key))));
  const env = { ...inherited, ...unattendedEnv };
  const child = spawn(file, args, { cwd, env, timeout,
    detached: timeout === undefined && process.platform !== 'win32', windowsVerbatimArguments: verbatim,
    stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => { diagnostic = (diagnostic + text).slice(-2000); });
  const stopped: { reason?: Error; done?: Promise<void> } = {};
  const unwatch = watch?.((reason) => {
    stopped.reason ??= reason;
    stopped.done ??= stopTree(child, 30_000);
  });
  try {
    const { code, signal } = await closed(child);
    await stopped.done;
    if (stopped.reason) throw stopped.reason;
    if (code !== 0) throw new Error(`${signal ?? `exit ${String(code)}`}${diagnostic.trim() ? `: ${oneLine(diagnostic)}` : ''}`);
  } finally { unwatch?.(); }
}

export function diskSpaceProblem(cwd: string, stateDir: string, tempDir = tmpdir(), stat: (dir: string) => { bavail: number; bsize: number } = statfsSync) {
  const minimum = 2 * 1024 ** 3;
  for (const dir of new Set([stateDir, tempDir, cwd])) {
    let disk;
    // Unknown free space is no reason to stop the night.
    try { disk = stat(dir); } catch { continue; }
    if (disk.bavail * disk.bsize < minimum) return `Night needs at least 2 GiB free at ${dir}.`;
  }
  return null;
}

async function preflight(cwd: string, settings: NightSettings) {
  const programs = new Set(['git', settings.hunt.tirionBin, ...[settings.target.install, settings.target.addStryker, settings.target.testCommand]
    .map((line) => line.trim().split(/\s+/, 1)[0] ?? '')]);
  for (const program of programs) {
    const { file, args, verbatim } = commandInvocation(program, ['--version']);
    try { await command(file, args, cwd, 10_000, verbatim); }
    catch { throw new Error(`Night requires a working ${program || 'target command'} executable.`); }
  }
}

export function createServices(cwd: string, settings: NightSettings): NightServices {
  const { name, stateDir } = settings;
  const worker = fileURLToPath(new URL('./worker.js', import.meta.url));
  const log = (date: string, message: string) => { createNightLog(cwd, date, name, settings.rehearsal).write('system', message); };
  const task = (phase: string, epoch?: string) => journalRecords(stateDir, `${phase}:${name}`, epoch);
  const connected = (timeoutMs?: number) => probeNetwork(settings.target.repo, timeoutMs);
  const { writer, reviewer } = settings.plans;
  const models = [writer.primary, reviewer.primary, writer.fallback, reviewer.fallback, settings.reportModel]
    .filter((model) => model !== undefined);
  const runner = createRunner(stateDir);
  /** Last resort for a phase worker that hangs. Counts only the minutes in which it could have saved something. */
  const watchWorker = (job: Job): Watch => (stop) => {
    let latest = Date.now();
    let silentMinutes = 0;
    let ended = false;
    let pending: Promise<void> | undefined;
    const check = async () => {
      const [phase, ...inner] = await Promise.all([task('night-phase', job.shift.date),
        ...['scout', 'hunt', 'ship', 'preview', 'measurement'].map((name) => task(name))]);
      const saved = [phase, ...inner].flat().reduce((time, { updatedAt }) => Math.max(time, Date.parse(updatedAt)), 0);
      if (saved > latest) {
        latest = saved;
        silentMinutes = 0;
        return;
      }
      // The last record of each account, and of the provider, tells whether that pause is still open. No wait passes the deadline.
      const pauses = new Map([...pauseHistory(phase), ...pauseHistory(phase, 'sign-in-check:')].map((pause) => [pause.account, pause]));
      if ([...pauses.values()].some(({ end, until }) => end === null && Math.min(until, job.shift.deadline) > Date.now())) return;
      if (!await connected()) return;
      silentMinutes++;
      if (silentMinutes >= 90 && !ended) stop(new Error(`${job.id} made no progress for 90 minutes`));
    };
    const timer = setInterval(() => {
      pending ??= check().catch((error: unknown) => { console.error(`Worker check failed: ${String(error)}`); })
        .finally(() => { pending = undefined; });
    }, 60_000);
    return () => { ended = true; clearInterval(timer); };
  };
  return {
    now: Date.now, sleep: async (ms) => { await setTimeout(ms); }, log, connected,
    noFallback: [...(writer.fallback ? [] : ['Writer']), ...(reviewer.fallback ? [] : ['Reviewer'])],
    preflight: () => preflight(cwd, settings),
    checkDisk: () => diskSpaceProblem(cwd, stateDir),
    checkLogMode: (date) => { assertNightLogMode(cwd, date, name, settings.rehearsal); },
    checkLogins: (launch, write) => checkLogins(models, claudeCredentialsPath(homedir(), process.env.CLAUDE_CONFIG_DIR), launch, {
      now: Date.now, readFile: (path) => readFileSync(path, 'utf8'),
      health: (model, previousStop) => checkModelHealth(runner, settings.hunt.tirionBin, model, undefined,
        { previousStop, logPermission: (role, message) => { write(`${role}: ${message}`); } }),
    }, write),
    async execute(job) {
      let failure: unknown;
      try { await command(process.execPath, [worker, JSON.stringify(job), String(process.pid)], cwd, undefined, false, watchWorker(job)); }
      catch (error) { failure = error; }
      const done = (await task('night-phase', job.shift.date)).filter(({ status }) => status === 'succeeded');
      const receipt = done.find(({ stepId }) => stepId === job.id);
      if (receipt) return receipt.result as PhaseResult;
      if (job.phase === 'reporter' && done.some(({ stepId }) => stepId === 'report-sealed')) return {};
      throw failure instanceof Error ? failure : new Error(`Missing child result for ${job.id}.`);
    },
    async progress(job: Job) {
      const own = await task('night-phase', job.shift.date);
      const inner = ['scout', 'hunt', 'ship'].includes(job.phase) ? await task(job.phase) : [];
      const meaningful = own.filter(({ stepId }) => !bookkeeping.test(stepId));
      return [...meaningful, ...inner].filter(({ status }) => status === 'succeeded').length;
    },
    monitor(date, probe) {
      let pending: Promise<unknown> | undefined;
      const timer = setInterval(() => {
        pending ??= probe().catch((error: unknown) => {
          const message = `network check failed: ${String(error)}`;
          try { log(date, message); }
          catch (logError) { console.error(`${message}; could not write the night log: ${String(logError)}`); }
        }).finally(() => { pending = undefined; });
      }, networkInterval);
      return async () => { clearInterval(timer); await pending; };
    },
    async reportFailed(shift, reason) {
      const { counts } = await collectEvidence(stateDir, name, shift);
      const release = await waitForLock(nightLogLock(stateDir, shift.date, name));
      try {
        const night = createNightLog(cwd, shift.date, name, settings.rehearsal);
        finishNightLog(night.file, { failure: reason }, shift.start, Date.now(), counts);
      } finally { release(); }
    },
    async heartbeat(date) {
      const start = (await task('night', date)).find(({ stepId, status }) => stepId === 'start' && status === 'succeeded')?.result as { start: number } | undefined;
      let pending = Promise.resolve();
      const timer = setInterval(() => {
        pending = pending.then(async () => {
          const since = start?.start ?? 0;
          const [hunt, ship] = await Promise.all([task('hunt'), task('ship')]);
          const records = [...hunt, ...ship].filter((row) => row.status === 'succeeded' && Date.parse(row.updatedAt) >= since);
          const bases = new Map(ship.filter(({ status, stepId }) => status === 'succeeded' && stepId === 'plan')
            .map(({ epochId, result }) => [epochId, (result as { sha: string }).sha]));
          const killed = new Set(records.filter(({ stepId }) => stepId.startsWith('shipment:')).flatMap(({ epochId, result }) => {
            const shipment = result as ShipResult;
            return shipment.pr ? shipment.survivors.map((key) => JSON.stringify([bases.get(epochId) ?? null, key])) : [];
          }));
          const outcomes = records.filter(({ taskId, stepId }) => taskId === `hunt:${name}` && stepId.startsWith('src/')).map(({ result }) => result as Outcome);
          const prs = records.filter(({ stepId }) => stepId.startsWith('pr-opened:')).map(({ result }) => result as { pr: ShipResult['pr'] }).filter(({ pr }) => pr);
          const tests = outcomes.reduce((count, outcome) => {
            const proof = outcome.attempts.at(-1)?.verification;
            return count + (outcome.verdict === 'approved' && proof?.verdict === 'accepted' ? proof.addedTests ?? 0 : 0);
          }, 0);
          const release = await waitForLock(nightLogLock(stateDir, date, name));
          try {
            const phase = await task('night-phase', date);
            const frozen = phase.some(({ stepId, status }) => stepId === 'report-log-frozen' && status === 'succeeded');
            const pause = pauseHistory(phase).at(-1);
            if (!frozen) log(date, pause?.end === null ? `paused since ${clock.format(pause.start)}, next try ${clock.format(pause.until)}`
              : `still working: ${counted(outcomes.length, 'survivor')} judged, ${counted(tests, 'test')} approved, ${counted(prs.length, 'PR')} open, ${counted(killed.size, 'mutant')} killed`);
          } finally { release(); }
        }).catch((error: unknown) => { console.error(`Heartbeat unavailable: ${String(error)}`); });
      }, quarterHour);
      return async () => { clearInterval(timer); await pending; };
    },
  };
}
