import { appendFileSync, closeSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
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
  return `${String(night.getFullYear())}-${twoDigits(night.getMonth() + 1)}-${twoDigits(night.getDate())}`;
}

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

export function createNightLog(projectDir: string, priorNight?: string, target?: string, rehearsal?: boolean) {
  const dir = join(projectDir, 'runs');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const offset = -new Date(now).getTimezoneOffset();
  const utc = `UTC${offset < 0 ? '-' : '+'}${twoDigits(Math.floor(Math.abs(offset) / 60))}:${twoDigits(Math.abs(offset) % 60)}`;
  const date = priorNight ?? nightDate(now);
  const file = nightLogPath(projectDir, date, target);
  let resumed = false;
  try {
    writeFileSync(file, `Graveyard Shift${rehearsal ? ' — Rehearsal' : ''} — night of ${date} (${utc})\n`, { flag: 'wx' });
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
