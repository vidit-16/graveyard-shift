import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Log = (step: string, event: string, duration: number, error?: string) => void;
import type { CrewRole } from '../crew.js';

export type Role = 'system' | CrewRole;

const twoDigits = (value: number) => String(value).padStart(2, '0');

export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
export const counted = (count: number, singular: string, plural = `${singular}s`) => `${String(count)} ${count === 1 ? singular : plural}`;

export function nightDate(now: number): string {
  // One night's shift can span midnight. Roll over at local noon, not UTC midnight.
  const night = new Date(now);
  if (night.getHours() < 12) night.setDate(night.getDate() - 1);
  return localDate(night.getTime());
}

export function localDate(now: number): string {
  const day = new Date(now);
  return `${String(day.getFullYear())}-${twoDigits(day.getMonth() + 1)}-${twoDigits(day.getDate())}`;
}

export const previewedPRs = (count: number) => `${counted(count, 'PR')} previewed (demo: not opened)`;

export const nightLabel = (date: string, target?: string) => !target || target === 'date-fns' ? date : `${date}-${target}`;
export const nightLogLock = (stateDir: string, date: string, target: string) => join(stateDir, `night-log-${nightLabel(date, target)}.sqlite`);

const nightLogPath = (projectDir: string, date: string, target?: string) => join(projectDir, 'runs', `night-${nightLabel(date, target)}.log`);
const rehearsalHeader = 'Graveyard Shift — Rehearsal —';

export function assertNightLogMode(projectDir: string, date: string, target: string | undefined, rehearsal: boolean) {
  let fd: number;
  try { fd = openSync(nightLogPath(projectDir, date, target), 'r'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const header = Buffer.alloc(Buffer.byteLength(rehearsalHeader));
    const bytes = readSync(fd, header, 0, header.length, 0);
    const text = header.toString('utf8', 0, bytes);
    if (!(rehearsal ? text === rehearsalHeader : text.startsWith('Graveyard Shift — night of '))) {
      throw new Error('Cannot reuse a night log across rehearsal and official runs. Use a separate run directory.');
    }
  } finally { closeSync(fd); }
}

export function createNightLog(projectDir: string, priorNight?: string, target?: string, rehearsal?: boolean, demo = false) {
  const dir = join(projectDir, 'runs');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const offset = -new Date(now).getTimezoneOffset();
  const utc = `UTC${offset < 0 ? '-' : '+'}${twoDigits(Math.floor(Math.abs(offset) / 60))}:${twoDigits(Math.abs(offset) % 60)}`;
  const date = priorNight ?? nightDate(now);
  const file = nightLogPath(projectDir, date, target);
  let resumed = false;
  try {
    const edition = demo ? 'Demo —' : `${rehearsal ? 'Rehearsal — ' : ''}night of`;
    writeFileSync(file, `Graveyard Shift — ${edition} ${date} (${utc})\n`, { flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    if (rehearsal !== undefined) assertNightLogMode(projectDir, date, target, rehearsal);
    resumed = true;
  }
  return { date, file, resumed, write(role: Role | `${CrewRole} → ${CrewRole}`, message: string, duration?: number) {
    const time = new Date(Date.now());
    const clock = [time.getHours(), time.getMinutes(), time.getSeconds()].map(twoDigits).join(':');
    const seconds = Math.round((duration ?? 0) / 1000);
    const elapsed = seconds > 0 ? ` (${String(seconds)}s)` : '';
    appendFileSync(file, `${clock}  ${role.padEnd(8)}  ${oneLine(message).replace(/\b(?:[a-f\d]{64}|[a-f\d]{40})\b/gi, (hash) => hash.slice(0, 12))}${elapsed}\n`);
  } };
}

// Called with the night-log lock held, after the other log writers have stopped.
export function finishNightLog(file: string, result: { reportName: string; republished?: boolean } | { failure: string }, start: number, end: number,
  { judged, approvedTests, prs, killed }: { judged: number; approvedTests: number; prs: number; killed: number },
  demo?: { killedKeys: string[]; previews: string[]; before: number | null; after: number | null }) {
  const status = 'reportName' in result ? `Night over: ${result.reportName} written; exit status 0`
    : `Report failed: ${oneLine(result.failure) || 'Reporter did not finish'}; exit status 1`;
  const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const elapsed = Math.floor(Math.max(0, end - start) / 1000);
  const length = `${String(Math.floor(elapsed / 3600))}h ${String(Math.floor(elapsed / 60) % 60)}m ${String(elapsed % 60)}s`;
  const text = readFileSync(file, 'utf8');
  const footer = /^\d{2}:\d{2}:\d{2} {2}system {4}(?:Night over|Report (?:written|failed)): /;
  const lines = text.trimEnd().split('\n');
  const closing = footer.test(lines.at(-1) ?? '') ? lines.pop() : undefined;
  const kills = demo ? `${counted(demo.killedKeys.length, 'mutant')} killed by approved tests` : `${counted(killed, 'mutant')} killed`;
  const delivery = demo ? previewedPRs(demo.previews.length) : counted(prs, 'PR');
  const score = demo && demo.before !== null && demo.after !== null ? `; projected mutation score ${String(demo.before)}% → ${String(demo.after)}%` : '';
  const totals = `${counted(judged, 'survivor')} judged, ${kills}, ${counted(approvedTests, 'test')} approved, ${delivery}${score}.`;
  if (closing?.slice(20).startsWith(`${status}; shift `) && closing.endsWith(`; ${totals}`) &&
      !('republished' in result && result.republished)) return;
  const body = lines.join('\n') + '\n';
  const summary = `${clock.format(end)}  system    ${status}; shift ${clock.format(start)}–${clock.format(end)} local (${length}); ${totals}`;
  writeFileSync(`${file}.tmp`, body + summary + '\n');
  renameSync(`${file}.tmp`, file);
}

// The footer must already be on disk; keep it last so report parity still reads the sealed log.
// The caller holds the night-log lock and has not yet recorded the report receipt.
export function noteBeforeNightFooter(file: string, message: string) {
  const text = readFileSync(file, 'utf8');
  const closing = text.lastIndexOf('\n', text.length - 2) + 1;
  const note = `${text.slice(closing, closing + 8)}  system    ${oneLine(message)}\n`;
  writeFileSync(`${file}.tmp`, text.slice(0, closing) + note + text.slice(closing));
  renameSync(`${file}.tmp`, file);
}

export function createLog(projectDir: string, kind: 'scout' | 'hunt' | 'ship' = 'scout'): Log {
  const dir = join(projectDir, 'runs');
  mkdirSync(dir, { recursive: true });
  let timestamp = Date.now();
  for (;;) {
    const file = join(dir, `${new Date(timestamp).toISOString().replaceAll(':', '-')}-${kind}.log`);
    try {
      writeFileSync(file, '', { flag: 'wx' });
      return (step, event, duration, error) => {
        appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), step, event, duration, error }) + '\n');
      };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      timestamp++;
    }
  }
}
