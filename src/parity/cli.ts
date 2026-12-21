import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadEnv, parseScoutSettings } from '../config.js';
import { ledgerPath, verifyLedger } from '../ledger.js';
import { nightLabel } from '../scout/log.js';
import type { Fetch } from '../shipper/remote.js';
import { checkGitHub } from './github.js';
import { metrics, readNightLog } from './log.js';
import { parityPaths } from './paths.js';
import { checkOutcomeTotals, compareVerdicts, ledgerRecords, parseReport } from './records.js';

const datePattern = /^\d{4}-\d\d-\d\d$/;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Unknown error';

function latestReport(runs: string) {
  const latest = readdirSync(runs, { withFileTypes: true }).filter((entry) => entry.isFile() &&
    /^report-\d{4}-\d\d-\d\d(?:-[\w-]+)?\.json$/.test(entry.name))
    .map(({ name }) => name).sort((a, b) => b.localeCompare(a))[0];
  if (!latest) throw new Error('No dated report JSON in runs/.');
  return latest;
}

export async function main(args = process.argv.slice(2), cwd = process.cwd(), fetcher: Fetch = fetch): Promise<number> {
  const env = process.env;
  const print = (line: string) => {
    for (const secret of [env.GS_GITHUB_TOKEN, env.GS_SONAR_TOKEN]) {
      if (secret?.trim()) line = line.replaceAll(secret.trim(), '[redacted]');
    }
    console.log(line.replaceAll('\r', ' ').replaceAll('\n', ' '));
  };
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      log: { type: 'string' }, report: { type: 'string' }, ledger: { type: 'string' },
      'state-dir': { type: 'string' }, offline: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
      print('Usage: npm run parity -- [YYYY-MM-DD] [--offline] [--report FILE] [--log FILE] [--ledger FILE] [--state-dir DIR]');
      print('Paths must stay inside the crew folder (including runs/ and local state) or a folder named in .env (GS_PARITY_ROOTS or GS_STATE_DIR).');
      print('Relative paths start at the crew folder. Parent (..) segments and links outside the allowed folder are not permitted.');
      return 0;
    }
    const [date] = positionals;
    if (positionals.length > 1 || (date !== undefined && !datePattern.test(date))) throw new Error('Expected one optional date (YYYY-MM-DD).');
    loadEnv('.env', cwd);
    const scout = parseScoutSettings(env, cwd);
    const allowedPath = parityPaths(cwd);
    const runs = join(cwd, 'runs');
    const reportPath = values.report ?? (date ? join(runs, `report-${nightLabel(date, scout.target)}.json`)
      : join(runs, latestReport(allowedPath(runs, 'runs/'))));
    const reportFile = allowedPath(reportPath, '--report');
    const report = parseReport(readFileSync(reportFile, 'utf8'));
    if (date !== undefined && date !== report.date) throw new Error(`Requested ${date} but the report is for ${report.date}.`);
    const logFile = allowedPath(values.log ?? join(dirname(resolve(cwd, reportPath)), `night-${nightLabel(report.date, report.target)}.log`), '--log');
    const checks: boolean[] = [];
    const check = (name: string, issues: string[], success = 'ok', note = '') => {
      print(`${name}: ${issues.length ? issues.join('; ') : success}${note}`);
      checks.push(!issues.length);
    };
    const attempt = <T>(run: () => T): { data: T; error?: never } | { data?: never; error: string } => {
      try { return { data: run() }; }
      catch (error) { return { error: errorMessage(error) }; }
    };
    const ledger = attempt(() => {
      const state = values['state-dir'] ?? scout.stateDir;
      if (values['state-dir'] !== undefined || values.ledger === undefined) allowedPath(state, '--state-dir');
      const file = allowedPath(values.ledger ?? ledgerPath(resolve(cwd, state)), '--ledger');
      for (const suffix of ['-wal', '-shm', '-journal']) allowedPath(file + suffix, '--ledger');
      return verifyLedger(state, { file });
    });
    check('Ledger', ledger.data ? [] : [ledger.error], ledger.data ? `ok (${String(ledger.data.count)} entries)` : 'ok');
    const proof = ledger.data ? attempt(() => ledgerRecords(ledger.data.entries, report)) : { error: 'ledger did not verify' };
    const log = attempt(() => readNightLog(readFileSync(logFile, 'utf8'), report.date));
    const totals: string[] = [];
    if (!log.data) totals.push(log.error);
    else {
      if (!log.data.closing) totals.push('missing closing line');
      if (!log.data.finish && !log.data.heartbeat) totals.push('missing still working line');
      if (log.data.finish?.failed) totals.push('closing line says the report failed (exit status 1)');
    }
    if (!proof.data) totals.push(proof.error);
    if (report.prs.length !== report.counts.prs) totals.push(`report lists ${String(report.prs.length)} PRs but counts ${String(report.counts.prs)}`);
    const reportTests = report.outcomes.filter(({ verdict }) => verdict === 'approved').reduce((sum, item) => sum + (item.approvedTests ?? 0), 0);
    if (reportTests !== report.counts.approvedTests) totals.push(`report verdicts count ${String(reportTests)} approved tests, not ${String(report.counts.approvedTests)}`);
    for (const [source, counts] of [['ledger', proof.data?.counts], ['last still working line', log.data?.finish ? undefined : log.data?.heartbeat], ['closing line', log.data?.closing]] as const) {
      if (!counts) continue;
      for (const metric of metrics) {
        if (counts[metric] !== report.counts[metric]) {
          totals.push(`${source} ${metric} = ${String(counts[metric] ?? 'not recorded')}, report = ${String(report.counts[metric])}`);
        }
      }
    }
    check('Counts', totals, 'ok', proof.data?.countedApprovedVerdicts
      ? ' (ledger approvedTests counted from approved verdicts where not recorded)' : '');
    check('Verdicts', proof.data ? compareVerdicts(report.outcomes, proof.data.outcomes) : [proof.error]);
    if (values.offline) check('GitHub', [], 'skipped (--offline)');
    else {
      try { check('GitHub', await checkGitHub(report, env, cwd, fetcher)); }
      catch (error) { check('GitHub', [`GitHub not checked: ${errorMessage(error)}`]); }
    }
    check('Outcome totals', checkOutcomeTotals(report));
    const times: string[] = [];
    if (!log.data) times.push(log.error);
    else {
      const { first, last, finish } = log.data;
      const iso = (time: number) => new Date(time).toISOString();
      if (report.start > report.finished) times.push('report start is after finish');
      for (const [name, time] of [['start', report.start], ['finish', report.finished]] as const) {
        if (time < first || time > last) times.push(`report ${name} ${iso(time)} is outside ${iso(first)}–${iso(last)}`);
      }
      if (finish) {
        if (finish.time + 999 < report.finished) times.push('closing time is before the report finish');
        const reportStartClock = Math.floor((report.start - finish.midnight) / 1000) % 86_400;
        if (finish.startClock !== reportStartClock) times.push('closing line shift start does not match the report');
        const min = Math.floor((finish.time - report.start) / 1000);
        const max = Math.floor((finish.time + 999 - report.start) / 1000);
        if (finish.duration < min || finish.duration > max) times.push('closing line shift duration does not match the report start and closing time');
      }
    }
    check('Time span', times);
    return checks.every(Boolean) ? 0 : 1;
  } catch (error) {
    print(`Parity: ${errorMessage(error)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
