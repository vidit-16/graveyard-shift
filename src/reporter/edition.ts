import type { Facts } from './facts.js';

const minute = 60_000;

export function isNightShift({ shift, finished, timeZone, demo }: Pick<Facts, 'shift' | 'finished' | 'timeZone' | 'demo'>) {
  if (demo) return false;
  const elapsed = finished - shift.start;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return false;
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: 'numeric', hourCycle: 'h23' });
  let night = 0;
  let day = 0;
  // Use actual elapsed minutes and their local hour, so repeated and skipped hours
  // at a daylight-saving transition count only for as long as they occurred.
  for (let cursor = shift.start; cursor < finished;) {
    const next = Math.min(finished, (Math.floor(cursor / minute) + 1) * minute);
    const localHour = Number(hour.format(cursor));
    if (localHour >= 20 || localHour < 6) night += next - cursor;
    else day += next - cursor;
    if (night > elapsed / 2) return true;
    if (day >= elapsed / 2) return false;
    cursor = next;
  }
  return false;
}
