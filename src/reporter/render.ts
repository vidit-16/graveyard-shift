import { oneLine } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Facts } from './facts.js';
import type { Score } from './measure.js';

export type Wording = { opening: string; headline: string; holes: string[] };

const numbers = (text: string) => text.match(/\d+(?:[.,]\d+)*/g) ?? [];
const links = (text: string) => text.match(/(?:https?:\/\/|file:\/\/)[^\s)<>"]+/g) ?? [];

export function validatedWording(answer: string | null, facts: Facts): Wording | null {
  if (!answer) return null;
  let value: Partial<Wording> | null;
  try { value = JSON.parse(answer) as Partial<Wording> | null; } catch { return null; }
  if (typeof value?.opening !== 'string' || typeof value.headline !== 'string' || !Array.isArray(value.holes) || value.holes.length !== facts.shipping.length) return null;
  const pieces = [value.opening, value.headline, ...value.holes];
  const validText = (text: unknown): text is string => typeof text === 'string' && text.length > 0 && text.length <= 350 && oneLine(text) === text;
  if (!pieces.every(validText) || (value.opening.match(/[.!?](?: |$)/g) ?? []).length > 2 ||
      (value.headline.match(/[.!?](?: |$)/g) ?? []).length > 1) return null;
  const source = JSON.stringify(facts);
  const allowedNumbers = new Set(numbers(source));
  const allowedLinks = new Set(facts.shipping.map(({ pr }) => pr.url));
  if (pieces.some((piece) => numbers(piece).some((number) => !allowedNumbers.has(number)) || links(piece).some((url) => !allowedLinks.has(url)) ||
      ['score', 'improv', '%', 'www.'].some((word) => piece.toLowerCase().includes(word)) ||
      // The code attaches verified links; exclude alternate Markdown link and HTML targets.
      ['[', ']', '<', '>', '`'].some((symbol) => piece.includes(symbol)))) return null;
  return { opening: value.opening, headline: value.headline, holes: value.holes };
}

const list = (values: string[]) => values.length ? values.map((item) => `- ${oneLine(item)}`).join('\n') : 'None recorded.';
const quote = (text: string) => text.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
const percent = (value: Score | null) => value?.percent === null || value?.percent === undefined ? 'not measured'
  : `${String(value.percent)}% (${String(value.detected)}/${String(value.total)})`;

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const counted = (count: number, singular: string, plural = `${singular}s`) => `${String(count)} ${count === 1 ? singular : plural}`;

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 0) return ms > 0 ? '<1 min' : '0 min';
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = counted(Math.floor(minutes / 60), 'hour');
  const remainder = minutes % 60;
  return remainder ? `${hours} ${String(remainder)} min` : hours;
}

function pauseSummary({ start, end, lengthMs, failures }: Facts['pauses'][number]): string {
  const first = failures[0];
  const different = failures.find(({ reason }) => reason !== first?.reason);
  const range = `${clock.format(start)} to ${end === null ? 'still open' : clock.format(end)}`;
  const elapsed = lengthMs === null ? '' : ` (${duration(lengthMs)})`;
  const reasons = first ? `${first.role}, ${first.reason}` : 'provider';
  const next = different ? `; ${different.role === first?.role ? '' : `${different.role}, `}${different.reason}` : '';
  return `${range}${elapsed}: ${reasons}${next}; ${counted(failures.length, 'try', 'tries')}`;
}

function holes(facts: Facts, wording: Wording | null) {
  return list(facts.shipping.map(({ pr, file, survivors, pending }, index) => {
    const evidence = facts.holes.find((item) => survivors.includes(item.key));
    const name = fileLabel(file);
    const fallback = evidence ? `The tests now catch a change from ${oneLine(evidence.original)} to ${oneLine(evidence.mutation)} at ${evidence.label}.`
      : `The tests exercise mutations in ${name}.`;
    return `${pending ? `The PR for ${name} opened, but its final shipment record is incomplete.` : wording?.holes[index] ?? fallback} ${pr.url}`;
  }));
}

function attention(facts: Facts) {
  return list([
    ...facts.shipping.filter(({ gate, error, pending }) => pending || gate === 'failed' || gate === 'no-verdict' || error).map(({ pr, gate, error }) =>
      `${pr.url}: check the analysis for the shipped commit (SonarQube ${gate})${error ? `; ${error}` : ''}.`),
    ...facts.failedShipments.map(({ file, error, dropped }) => `${file}: ${error ?? dropped.map(({ reason }) => reason).join('; ')}`),
    ...facts.outcomes.filter(({ verdict }) => verdict === 'unreviewed' || verdict === 'disputed').map(({ label, reason, verdict }) =>
      `${label}: inspect the proposal and Reviewer evidence (${verdict}): ${reason}`),
  ]);
}

function unclosed(facts: Facts) {
  const remaining = ['equivalent', 'unrealistic', 'stubborn', 'rejected-by-reviewer', 'unreviewed', 'disputed'];
  const summaries = remaining.flatMap((kind) => {
    const items = facts.outcomes.filter(({ verdict }) => verdict === kind);
    const example = items[0];
    return example ? [`${String(items.length)} ${kind}; example: ${example.label} — ${example.reason}`] : [];
  });
  const shipped = new Set(facts.shipping.flatMap(({ survivors }) => survivors));
  return list([...summaries,
    ...(facts.outstanding.length ? [`${counted(facts.outstanding.length, 'survivor')} ${facts.outstanding.length === 1 ? 'was' : 'were'} not judged; review the unfinished candidates and recorded phase failures in the JSON report.`] : []),
    ...facts.outcomes.filter(({ key, verdict }) => (verdict === 'approved' || verdict === 'covered') && !shipped.has(key))
      .map(({ label }) => `${label}: approved coverage was not confirmed in a shipment.`),
    ...[...facts.shipping, ...facts.failedShipments].flatMap(({ dropped }) => dropped.map(({ key, reason }) => `${key}: ${reason}`)),
  ]);
}

export function renderReport(facts: Facts, wording: Wording | null): string {
  const { counts, measurement, shift, ledger } = facts;
  const headline = counts.prs ? wording?.headline ?? `Opened ${String(counts.prs)} test PRs for ${facts.target}.` : 'No tests were shipped this night.';
  const gateCounts = ['passed', 'failed', 'no-verdict', 'not-run'].map((gate) => `${String(facts.shipping.filter((item) => item.gate === gate).length)} ${gate}`);
  const bugs = facts.outcomes.filter(({ verdict }) => verdict === 'possible-bug');
  return [`# ${headline}`, wording?.opening ?? '',
    '## Results', facts.analysis, `Mutation score: ${percent(measurement.before)} → ${percent(measurement.after)}.`,
    `Files scanned for this comparison (${String(measurement.files.length)}): ${measurement.files.join(', ') || 'none'}.`, measurement.error ?? '',
    `${String(counts.approvedTests)} tests approved in ${String(counts.approvals)} proposals; ${String(counts.prs)} PRs opened. SonarQube: ${gateCounts.join(', ')}.`,
    `${counted(counts.started, 'survivor')} started, ${String(counts.finished)} finished, ${String(counts.unfinished)} left unfinished.`,
    `${counted(counts.coveredByPriorPR, 'survivor')} already covered by an open PR (including merged PRs).`,
    counts.unknownApprovedTestCounts ? `Test counts unavailable for ${String(counts.unknownApprovedTestCounts)} approved proposals.` : '',
    '## Holes closed', holes(facts, wording), '## Possible bugs found',
    bugs.length ? bugs.map(({ label, reason }) => `### ${label}\n\n${quote(reason)}`).join('\n\n') : 'None reported.',
    '## Needs you', attention(facts), '## Couldn’t close', unclosed(facts), '## What went wrong',
    list([...facts.pauses.map(pauseSummary),
    ...facts.waits.map(({ start, end, lengthMs, reason }) =>
      `${clock.format(start)} to ${clock.format(end)} (${duration(lengthMs)}): ${reason}`),
    ...facts.leftUnfinished.map(({ key, reason }) => `${key}: unfinished: ${reason}`),
    ...facts.incidents, ...facts.outcomes.flatMap(({ label, rejections }) => rejections.map((reason) => `${label}: ${reason}`))]),
    '## Time and proof', `${new Date(shift.start).toISOString()} to ${new Date(facts.finished).toISOString()} (${duration(facts.finished - shift.start)}).`,
    list(facts.models.map(({ name, calls, elapsedMs, tokens }) => `${name}: ${counted(calls, 'call')}, ${duration(elapsedMs)}, ${Object.keys(tokens).length ? JSON.stringify(tokens) : 'no reported token counts'}.`)),
    `Ledger before the report receipt: ${String(ledger.count)} entries, hash ${ledger.latestHash ?? 'none'}. Run \`npm run verify-ledger\` with this shift’s state directory. The final report receipt seals the hashes of the JSON, Markdown, and night log.`,
  ].filter(Boolean).join('\n\n') + '\n';
}
