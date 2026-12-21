export const metrics = ['judged', 'approvedTests', 'prs', 'killed'] as const;
export type Metric = (typeof metrics)[number];
export type Counts = Record<Metric, number>;
type LogCounts = Partial<Record<Metric, number | undefined>>;

const clockPattern = /^\d\d:\d\d:\d\d$/;
const day = 86_400_000;

function seconds(clock: string) {
  if (!clockPattern.test(clock)) throw new Error('Invalid log clock.');
  const hours = Number(clock.slice(0, 2));
  const minutes = Number(clock.slice(3, 5));
  const seconds = Number(clock.slice(6));
  if (hours > 23 || minutes > 59 || seconds > 59) throw new Error('Invalid log clock.');
  return hours * 3600 + minutes * 60 + seconds;
}

function counter(text: string, labels: string[]) {
  const space = text.indexOf(' ');
  const n = Number(text.slice(0, space));
  return space > 0 && Number.isSafeInteger(n) && n >= 0 && String(n) === text.slice(0, space) && labels.includes(text.slice(space + 1)) ? n : undefined;
}

function summary(text: string, shipped: ReadonlyMap<string, number | undefined>, final = false): LogCounts {
  const parts = text.replace(/\.$/, '').split(', ');
  if (parts.length > 4 || (final && parts.length !== 4)) return {};
  const [judged = '', tests = '', prs = '', killed] = final ? [parts[0], parts[2], parts[3], parts[1]] : parts;
  const opened = counter(prs, ['PR', 'PRs', 'PR open', 'PRs open']);
  let total = killed === undefined ? 0 : counter(killed, ['mutant killed', 'mutants killed']);
  if (killed === undefined) {
    if (shipped.size !== opened) total = undefined;
    for (const n of shipped.values()) total = total === undefined || n === undefined ? undefined : total + n;
  }
  return { judged: counter(judged, ['survivor judged', 'survivors judged']),
    approvedTests: counter(tests, ['test approved', 'tests approved']), prs: opened, killed: total };
}

const span = /^shift (\d\d:\d\d:\d\d)–(\d\d:\d\d:\d\d) local \((\d{1,13})h (\d{1,2})m (\d{1,2})s\)$/;

function finishDetails(event: string, time: number, midnight: number, tick: number) {
  const fields = event.split('; ');
  fields.pop(); // Totals are checked separately.
  const shift = fields.pop();
  const exit = fields.pop();
  const status = fields.join('; ');
  const failed = status.startsWith('system    Report failed: ') && status.length > 25;
  const written = status.startsWith('system    Night over: ') && status.endsWith('.html written');
  if (!(failed && exit === 'exit status 1' || written && exit === 'exit status 0')) throw new Error('Invalid closing line report result or exit status.');
  const match = span.exec(shift ?? '');
  if (!match || seconds(match[2] ?? '') !== tick) throw new Error('Closing line shift end does not match its timestamp.');
  const [, start, , hours, minutes, secs] = match;
  const duration = Number(hours) * 3600 + Number(minutes) * 60 + Number(secs);
  if (!Number.isSafeInteger(duration) || Number(minutes) > 59 || Number(secs) > 59) throw new Error('Invalid closing line shift duration.');
  return { time, startClock: seconds(start ?? ''), midnight, duration, failed };
}

export function readNightLog(text: string, date: string) {
  const [header = '', ...lines] = text.trimEnd().split('\n');
  const offset = /\(UTC([+-]\d\d:\d\d)\)$/.exec(header.trimEnd())?.[1];
  const midnight = Date.parse(`${date}T00:00:00${offset ?? '?'}`);
  if (!header.includes(`— night of ${date} (`) || !Number.isFinite(midnight)) throw new Error('Log header date or UTC offset does not match the report.');
  let first = Infinity;
  let last = -Infinity;
  let prev: number | undefined;
  let days = 0;
  let heartbeat: LogCounts | undefined;
  let closing: LogCounts | undefined;
  let finish: ReturnType<typeof finishDetails> | undefined;
  const combined = new Map<string, number | undefined>();
  const shipped = new Map<string, number | undefined>();
  for (const [index, line] of lines.entries()) {
    const clock = line.slice(0, 8);
    if (!clockPattern.test(clock) || line.slice(8, 10) !== '  ') continue;
    const tick = seconds(clock);
    if (prev === undefined ? tick < 43_200 : prev - tick > 43_200) days++;
    prev = tick;
    const time = midnight + days * day + tick * 1000;
    first = Math.min(first, time);
    last = Math.max(last, time);
    const event = line.slice(10).trimEnd();
    if (event.startsWith('shipper   ')) {
      const [label, message] = event.slice(10).split(' -> ', 2);
      if (label && message) {
        if (message.includes(' combined, ')) combined.set(label, counter(message.split(' combined, ')[1] ?? '', ['survivor killed', 'survivors killed']));
        const [pr, detail] = message.split(', SonarQube ', 2);
        if (pr && detail !== undefined) {
          const identity = pr.replace(/ (?:opened|reused)$/, '');
          shipped.set(identity === 'local PR' ? `${label}:local` : identity, combined.get(label));
          combined.delete(label);
        }
      }
    }
    if (event.startsWith('system    still working: ')) heartbeat = summary(event.slice(25), shipped);
    if (event.startsWith('system    Night over: ') || event.startsWith('system    Report failed: ') && event.includes('; exit status ')) {
      if (index !== lines.length - 1) throw new Error('Closing line is not the last line of the log.');
      finish = finishDetails(event, time, midnight, tick);
      closing = summary(event.split('; ').at(-1) ?? '', shipped, true);
    } else if (event.startsWith('system    Report written: ') || event.startsWith('system    Report failed: ')) {
      closing = summary(event.split('; ').at(-1) ?? '', shipped);
    }
  }
  if (!Number.isFinite(first)) throw new Error('Log contains no timestamped events.');
  // A printed clock denotes the entire second, not just its first millisecond.
  return { first, last: last + 999, heartbeat, closing, finish };
}
