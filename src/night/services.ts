import { spawn } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { journalRecords } from '../journal.js';
import type { Outcome } from '../hunt/results.js';
import { commandInvocation } from '../scout/command.js';
import { createNightLog, oneLine } from '../scout/log.js';
import type { ShipResult } from '../shipper/index.js';
import { quarterHour, type Job, type NightServices, type PhaseResult } from './index.js';
import { unattendedEnv, type NightSettings } from './settings.js';

async function command(file: string, args: string[], cwd: string, timeout?: number, verbatim = false): Promise<void> {
  const child = spawn(file, args, { cwd, env: { ...process.env, ...unattendedEnv }, timeout,
    detached: timeout === undefined && process.platform !== 'win32', windowsVerbatimArguments: verbatim,
    stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => { diagnostic = (diagnostic + text).slice(-2000); });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${signal ?? `exit ${String(code)}`}${diagnostic.trim() ? `: ${oneLine(diagnostic)}` : ''}`));
    });
  });
}

async function preflight(cwd: string, settings: NightSettings) {
  const minimum = 2 * 1024 ** 3;
  for (const dir of new Set([cwd, settings.stateDir])) {
    const disk = statfsSync(dir);
    if (disk.bavail * disk.bsize < minimum) throw new Error(`Night needs at least 2 GiB free at ${dir}.`);
  }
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
  const log = (date: string, message: string) => { createNightLog(cwd, date, name).write('system', message); };
  const task = (phase: string, epoch?: string) => journalRecords(stateDir, `${phase}:${name}`, epoch);
  const connected = async () => {
    const repo = URL.canParse(settings.target.repo) ? new URL(settings.target.repo) : null;
    if (repo?.protocol !== 'https:' && repo?.protocol !== 'http:') return true;
    try { await fetch(repo.origin, { method: 'HEAD', signal: AbortSignal.timeout(5000) }); return true; }
    catch { return false; }
  };
  return {
    now: Date.now, sleep: async (ms) => { await setTimeout(ms); }, log, connected,
    preflight: () => preflight(cwd, settings),
    async execute(job) {
      await command(process.execPath, [worker, JSON.stringify(job), String(process.pid)], cwd);
      const row = (await task('night-phase', job.shift.date)).find((record) => record.stepId === job.id && record.status === 'succeeded');
      if (!row) throw new Error(`Missing child result for ${job.id}.`);
      return row.result as PhaseResult;
    },
    async progress(job: Job) {
      const own = await task('night-phase', job.shift.date);
      const inner = ['scout', 'hunt', 'ship'].includes(job.phase) ? await task(job.phase) : [];
      return [...own, ...inner].filter(({ status }) => status === 'succeeded').length;
    },
    async heartbeat(date) {
      const start = (await task('night', date)).find(({ stepId, status }) => stepId === 'start' && status === 'succeeded')?.result as { start: number } | undefined;
      let pending = Promise.resolve();
      const timer = setInterval(() => {
        pending = pending.then(async () => {
          const since = start?.start ?? 0;
          const records = (await Promise.all([task('hunt'), task('ship')])).flat().filter((row) =>
            row.status === 'succeeded' && Date.parse(row.updatedAt) >= since);
          const outcomes = records.filter(({ taskId, stepId }) => taskId === `hunt:${name}` && stepId.startsWith('src/')).map(({ result }) => result as Outcome);
          const prs = records.filter(({ stepId }) => stepId.startsWith('pr-opened:')).map(({ result }) => result as { pr: ShipResult['pr'] }).filter(({ pr }) => pr);
          log(date, `still working: ${String(outcomes.length)} survivors judged, ${String(outcomes.filter(({ verdict }) => verdict === 'approved').length)} tests approved, ${String(prs.length)} PRs open`);
        }).catch((error: unknown) => { log(date, `heartbeat unavailable: ${String(error)}`); });
      }, quarterHour);
      return async () => { clearInterval(timer); await pending; };
    },
  };
}
