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

function summary(text: string, shipped: ReadonlyMap<string, number | undefined>): LogCounts {
  const [judged = '', tests = '', prs = '', killed, ...rest] = text.replace(/\.$/, '').split(', ');
  if (rest.length) return {};
  const opened = counter(prs, ['PR', 'PRs', 'PR open', 'PRs open']);
  let total = killed === undefined ? 0 : counter(killed, ['mutant killed', 'mutants killed']);
  if (killed === undefined) {
    if (shipped.size !== opened) total = undefined;
    for (const n of shipped.values()) total = total === undefined || n === undefined ? undefined : total + n;
  }
  return { judged: counter(judged, ['survivor judged', 'survivors judged']),
    approvedTests: counter(tests, ['test approved', 'tests approved']), prs: opened, killed: total };
}

export function readNightLog(text: string, date: string) {
  const [header = '', ...lines] = text.split('\n');
  const offset = /\(UTC([+-]\d\d:\d\d)\)$/.exec(header.trimEnd())?.[1];
  const midnight = Date.parse(`${date}T00:00:00${offset ?? '?'}`);
  if (!header.includes(`— night of ${date} (`) || !Number.isFinite(midnight)) throw new Error('Log header date or UTC offset does not match the report.');
  let first = Infinity;
  let last = -Infinity;
  let prev: number | undefined;
  let days = 0;
  let heartbeat: LogCounts | undefined;
  let closing: LogCounts | undefined;
  const combined = new Map<string, number | undefined>();
  const shipped = new Map<string, number | undefined>();
  for (const line of lines) {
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
    if (event.startsWith('system    Report written: ') || event.startsWith('system    Report failed: ')) {
      closing = summary(event.split('; ').at(-1) ?? '', shipped);
    }
  }
  if (!Number.isFinite(first)) throw new Error('Log contains no timestamped events.');
  // A printed clock denotes the entire second, not just its first millisecond.
  return { first, last: last + 999, heartbeat, closing };
}
