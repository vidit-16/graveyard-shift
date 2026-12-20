import { redactSignInFile } from '../tirion.js';
import { humanFix } from '../night/attention.js';
import { counted, oneLine } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Facts } from './facts.js';
import type { Score } from './measure.js';
import { markdownCode } from './notices.js';
import { minutes, timelineTotals } from './timeline.js';
import type { Gate } from '../shipper/index.js';

export type Wording = { opening: string | null; headline: string | null; holes: (string | null)[] };

export function shipmentHole(facts: Facts, shipment: Facts['shipping'][number]) {
  return facts.holes.find(({ key, base }) => (base === undefined || base === shipment.base) && shipment.survivors.includes(key));
}

export function wordingInput(facts: Facts) {
  return { target: facts.target, counts: facts.counts, prs: facts.shipping.map((shipment) => {
    const evidence = shipmentHole(facts, shipment);
    return shipment.pending || !evidence ? null : { function: fileLabel(shipment.file), original: evidence.original, mutated: evidence.mutation,
      status: 'these changes are now caught by the new tests' };
  }) };
}

const numbers = (text: string) => text.match(/\p{N}+(?:[.,]\p{N}+)*/gu) ?? [];
const links = (text: string) => text.match(/(?:https?:\/\/|file:\/\/)[^\s)<>"]+/g) ?? [];

export function validatedWording(answer: string | null, facts: Facts): Wording | null {
  if (!answer) return null;
  let value: { opening?: unknown; headline?: unknown; holes?: unknown } | null;
  try { value = JSON.parse(answer) as typeof value; } catch {
    const markers = answer.match(/^\s*```[^\r\n]*$/gm);
    const body = /^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/im.exec(answer)?.[1];
    if (markers?.length !== 2 || body === undefined) return null;
    try { value = JSON.parse(body) as typeof value; } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = wordingInput(facts);
  const allowedNumbers = new Set(numbers(JSON.stringify(input)));
  const open = /\b(?:still|not caught|(?:don['’]t|doesn['’]t|can['’]t|cannot|never|not) (?:catch(?:es)?|detects?)|uncaught|remain\w*|missing)\b/i;
  const valid = (text: unknown, sentences: number, recordedNumbers = allowedNumbers) => typeof text === 'string' && text.length > 0 && text.length <= 350 &&
    oneLine(text) === text && (text.match(/[.!?](?: |$)/g) ?? []).length <= sentences && !open.test(text) &&
    numbers(text).every((number) => recordedNumbers.has(number)) && !links(text).length &&
    !['score', 'improv', '%', 'www.', '[', ']', '<', '>', '`'].some((word) => text.toLowerCase().includes(word)) ? text : null;
  const provided: unknown[] = Array.isArray(value.holes) ? value.holes : [];
  const opening = valid(value.opening, 2);
  const headline = valid(value.headline, 1);
  const gapAge = /\b(?:since|decades?-long|years?-long|months?-long|longstanding|long-standing)\b|\b(?:for|after) (?:[\p{N}\p{L}-]+ ){0,4}(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|decades?|ages)\b/iu;
  const holes = input.prs.map((pr, index) => {
    if (!pr) return null;
    const text = valid(provided[index], 1, new Set(numbers(JSON.stringify(pr))));
    if (!text || gapAge.test(text)) return null;
    const name = pr.function.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(text) && /\bnow\b/i.test(text) && /\b(?:catch(?:es)?|caught|detects?|spot(?:s)?|flags?)\b/i.test(text)
      ? text : null;
  });
  return opening || headline || holes.some(Boolean) ? { opening, headline, holes } : null;
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => redactSignInFile(text).replace(/[&<>"']/g, (char) => entities[char] ?? char);
export const displayHash = (value: string) => `<code title="${escapeHtml(value)}">${escapeHtml(value.slice(0, 12))}</code>`;

const list = (values: string[]) => values.length ? values.map((item) => `- ${oneLine(item)}`).join('\n') : 'None recorded.';
const quote = (text: string) => text.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
export const percent = (value: Score | null) => value?.percent === null || value?.percent === undefined ? 'not measured'
  : `${String(value.percent)}% (${String(value.detected)}/${String(value.total)})`;

export const clockFor = ({ timeZone }: Facts) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
export const gateLabel = (gate: Gate) => gate.replaceAll('-', ' ');
export const numberOrUnknown = (count: number | null | undefined) => count == null ? 'not recorded' : String(count);

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 0) return ms > 0 ? '<1 min' : '0 min';
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = counted(Math.floor(minutes / 60), 'hour');
  const remainder = minutes % 60;
  return remainder ? `${hours} ${String(remainder)} min` : hours;
}

function pauseSummary({ start, end, lengthMs, failures }: Facts['pauses'][number], clock: Intl.DateTimeFormat): string {
  const first = failures[0];
  const different = failures.find(({ reason }) => reason !== first?.reason);
  const range = `${clock.format(start)} to ${end === null ? 'still open' : clock.format(end)}`;
  const elapsed = lengthMs === null ? '' : ` (${duration(lengthMs)})`;
  const diagnostic = (reason: string) => reason.replace(/\s*·\s*sign in with `?claude auth login`?\.?$/i, '').trimEnd().replace(/\.$/, '');
  const reasons = first ? `the ${first.role} could not run: ${diagnostic(first.reason)}` : 'the provider was unavailable';
  const next = different ? `; ${different.role === first?.role ? '' : `the ${different.role} could not run: `}${diagnostic(different.reason)}` : '';
  return `${range}${elapsed}: ${reasons}${next} (${counted(failures.length, 'try', 'tries')}).`;
}

export function shipmentSentence(facts: Facts, index: number, wording: Wording | null): string {
  const shipment = facts.shipping[index];
  if (!shipment) return '';
  const { file, survivors, pending, detail } = shipment;
  const name = detail?.function ?? fileLabel(file);
  const evidence = shipmentHole(facts, shipment);
  if (pending) return `The PR for ${name} opened, but its final shipment record is incomplete.`;
  return wording?.holes[index] ?? (evidence ? `The tests now catch a change from ${markdownCode(oneLine(evidence.original))} to ${markdownCode(oneLine(evidence.mutation))} at ${evidence.label}.`
    : survivors.length ? `The shipped tests were checked against changes in ${name}.` : `No mutant details were recorded for ${name}.`);
}

export function accountActions(facts: Facts) {
  const clock = clockFor(facts);
  const priority = (service: string) => service === 'Claude' || service === 'ChatGPT' ? 0 : 1;
  return facts.accountIssues.filter(({ end }) => end === null).sort((a, b) => priority(a.service) - priority(b.service)).map(({ title, action, state, start, reviews, writer, service }) => {
      const held = (['test', 'claim'] as const).flatMap((kind) => {
        const count = reviews.filter((review) => review.kind === kind).length;
        return count ? [`${counted(count, kind === 'test' ? 'tested survivor' : 'checked claim')} ${count === 1 ? 'is' : 'are'} waiting for review`] : [];
      });
      if (writer) held.push('test writing was blocked');
      if (!held.length) held.push(service === 'Claude' || service === 'ChatGPT' ? 'model work was blocked' : 'shipping was blocked');
      return { title, action, detail: `${state} since ${clock.format(start)}; ${held.join('; ')}.` };
    });
}

export function otherActions(facts: Facts) {
  return [
    ...facts.failedShipments.map(({ file, error, dropped }) => `${file}: ${error ?? dropped.map(({ reason }) => reason).join('; ')}`),
    ...facts.shipping.filter(({ gate, error, pending }) => pending || gate === 'failed' || gate === 'no-verdict' || error).map(({ file, detail, gate, error, pending }) =>
      `${detail?.function ?? fileLabel(file)}: ${pending ? 'check the incomplete shipment record' : 'check the shipped commit'} (SonarQube ${gateLabel(gate)})${error ? `; ${error}` : ''}.`),
    ...facts.outcomes.filter(({ verdict }) => verdict === 'unreviewed' || verdict === 'disputed').map(({ label, reason, verdict }) =>
      `${label}: inspect the proposal and Reviewer evidence (${verdict}): ${reason}`),
  ];
}

function attention(facts: Facts) {
  const count = facts.shipping.length;
  return list([
    ...accountActions(facts).map(({ title, action, detail }) => `${title}: ${action.startsWith('run ') ? `run \`${action.slice(4)}\`` : action} — about 1 minute. ${detail}`),
    ...otherActions({ ...facts, outcomes: [] }),
    ...(count ? [`Review ${counted(count, 'pull request')}; added lines: ${numberOrUnknown(facts.counts.addedLines)}. ${facts.shipping.map(({ pr }) => pr.url).join(', ')}`] : []),
    ...otherActions({ ...facts, shipping: [], failedShipments: [] }),
    ...possibleBugs(facts).map(({ function: name, known, reason }) => `Check a possible bug in ${name}: ${reason}${known ? ` Already reported upstream: ${known.note} ${known.url}` : ''}`),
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

export function possibleBugs(facts: Facts) {
  return facts.outcomes.filter(({ verdict }) => verdict === 'possible-bug').map((outcome) => {
    const name = fileLabel(outcome.key.slice(0, outcome.key.indexOf(':')));
    return { ...outcome, function: name, known: facts.knownIssues?.find((issue) => issue.function === name) };
  }).sort((a, b) => Number(Boolean(a.known)) - Number(Boolean(b.known)));
}

export function shortReason(reason: string): string {
  const text = oneLine(reason);
  const limit = 160;
  const sentenceEnd = /[.!?](?=\s)/.exec(text)?.index;
  if (sentenceEnd !== undefined && sentenceEnd < limit) return `${text.slice(0, sentenceEnd)}…`;
  if (text.length <= limit) return text;
  const boundary = text.lastIndexOf(' ', limit);
  const firstSpace = text.indexOf(' ');
  return boundary > 0 ? `${text.slice(0, boundary)}…` : firstSpace > 0 && firstSpace <= limit ? `${text.slice(0, firstSpace)}…` : '…';
}

export function letGo(facts: Facts) {
  return (['equivalent', 'unrealistic', 'rejected-by-reviewer', 'stubborn'] as const).map((verdict) => {
    const items = facts.outcomes.filter((outcome) => outcome.verdict === verdict);
    return { verdict, count: items.length, reasons: verdict === 'unrealistic' || verdict === 'rejected-by-reviewer'
      ? items.map(({ label, reviewerReason }) => `${label}: ${reviewerReason ? shortReason(reviewerReason) : 'No reviewer reason recorded.'}`) : [] };
  });
}

type AccountIssue = Facts['accountIssues'][number];

function accountStatus({ service, state, start, end }: AccountIssue, clock: Intl.DateTimeFormat) {
  const when = end === null ? `since ${clock.format(start)}` : `from ${clock.format(start)} to ${clock.format(end)}`;
  const status = state === 'Signed out' ? `${end === null ? 'has been' : 'was'} signed out` : `reported ${state.toLowerCase()}`;
  return `${service} ${status} ${when}`;
}

export function frontStory(facts: Facts) {
  const n = facts.shipping.length;
  const openAccounts = n ? [] : facts.accountIssues.filter(({ end }) => end === null);
  const signedOut = openAccounts.find(({ state }) => state === 'Signed out' || state === 'Sign-in expired');
  const account = signedOut ?? openAccounts[0];
  const killed = facts.counts.killed;
  const hasProblems = problems(facts).length > 0;
  const headline = n ? killed ? `${counted(killed, 'mutant')} buried.` : `${counted(n, 'test PR')} opened.`
    : signedOut ? 'Nobody could sign in, so nothing was buried.'
      : account ? 'An account needs attention. No pull requests opened.'
        : hasProblems ? 'A rough shift. No pull requests opened.' : 'A quiet shift. No pull requests opened.';
  const pauses = facts.pauses.filter(({ start, failures }) => !account || start < account.start || !failures.length ||
    !failures.every(({ reason }) => {
      const fix = humanFix(reason);
      return fix?.service === account.service && fix.state === account.state;
    }));
  const shiftMs = facts.finished - facts.shift.start;
  const long = [...pauses.map(({ start, end }) => ({ start, end, phase: 'pause' })), ...facts.waits]
    .map(({ start, end, phase }) => ({ phase, ms: Math.min(end ?? facts.finished, facts.finished) - Math.max(start, facts.shift.start) }))
    .filter(({ ms }) => ms > 0 && ms > shiftMs / 4).sort((a, b) => b.ms - a.ms)[0];
  const slow = long?.phase === 'pause' ? ' A long pause slowed the night.'
    : long?.phase === 'network' ? ' A long network wait slowed the night.'
      : long?.phase === 'retry' ? ' A long wait before retrying slowed the night.' : '';
  const lede = n ? `${counted(n, 'pull request')} ${n === 1 ? 'is' : 'are'} ready for you to look at.`
    : account ? accountLede(account, clockFor(facts))
      : hasProblems ? 'See what interrupted the work below.' : 'There are no test changes to review.';
  return { headline: headline + slow, lede: lede + (long ? ` That stretch took ${minutes(long.ms)}.` : '') };
}

function accountLede(account: AccountIssue, clock: Intl.DateTimeFormat) {
  const reviews = (['test', 'claim'] as const).flatMap((kind) => {
    const count = account.reviews.filter((review) => review.kind === kind).length;
    return count ? [`${counted(count, kind === 'test' ? 'tested survivor' : 'checked claim')} ${count === 1 ? 'is' : 'are'} still waiting for review`] : [];
  });
  const status = account.state === 'Signed out' && reviews.length ? `${account.service} was signed out from ${clock.format(account.start)}`
    : accountStatus(account, clock);
  return `${status}${reviews.map((review) => `, and ${review}`).join('')}.`;
}

export function problems(facts: Facts) {
  const clock = clockFor(facts);
  const at = (time: number | undefined) => Number.isFinite(time) ? `${clock.format(time)} — ` : '';
  return [
    ...facts.accountIssues.map((issue) => ({ time: issue.start, text: `${accountStatus(issue, clock)}.` })),
    ...facts.pauses.map((pause) => ({ time: pause.start, text: pauseSummary(pause, clock) })),
    ...facts.waits.map(({ start, end, lengthMs, reason }) => ({ time: start, text: `${clock.format(start)} to ${clock.format(end)} (${duration(lengthMs)}): ${reason}` })),
    ...facts.leftUnfinished.map(({ key, label, reason, time }) => ({ time: Date.parse(time ?? ''),
      text: `${at(Date.parse(time ?? ''))}${label && label !== key ? `${label} (${key})` : key}: unfinished: ${reason}` })),
    ...facts.incidents.map((incident) => typeof incident === 'string' ? { time: 0, text: incident } : { ...incident, text: `${at(incident.time)}${incident.text}` }),
    ...facts.outcomes.flatMap(({ label, time, rejections }) => rejections.map((reason) => ({ time,
      text: `${at(time)}${label}: ${reason.replace(/Exact mutant at [^\r\n]+? was Survived\./g, 'The new test passed but did not catch the change.')}` }))),
  ].sort((a, b) => (a.time || Infinity) - (b.time || Infinity)).map(({ text }) => text);
}

export function reportWording(facts: Facts) {
  return facts.wording ? validatedWording(JSON.stringify(facts.wording), facts) : null;
}

export function renderReport(facts: Facts, wording = reportWording(facts)): string {
  const { counts, measurement, shift, ledger } = facts;
  const accountStory = !counts.prs && !facts.shipping.length && facts.accountIssues.some(({ end }) => end === null) ? frontStory(facts) : null;
  const headline = accountStory?.headline ?? (counts.prs ? wording?.headline ?? `Opened ${counted(counts.prs, 'test PR')} for ${facts.target}.` : 'No tests were shipped this night.');
  const gateCounts = ['passed', 'failed', 'no-verdict', 'not-run'].map((gate) => `${String(facts.shipping.filter((item) => item.gate === gate).length)} ${gate}`);
  const bugs = possibleBugs(facts);
  const timeline = timelineTotals(facts.timeline ?? []);
  const problemList = problems(facts);
  return redactSignInFile([`# ${headline}`, accountStory?.lede ?? wording?.opening ?? '',
    '## Results', facts.analysis, `Mutation score: ${percent(measurement.before)} → ${percent(measurement.after)}.`,
    `Files scanned for this comparison (${String(measurement.files.length)}): ${measurement.files.join(', ') || 'none'}.`, measurement.error ?? '',
    `${counted(counts.approvedTests, 'test')} approved in ${counted(counts.approvals, 'proposal')}; ${counted(counts.prs, 'PR')} opened. SonarQube: ${gateCounts.join(', ')}.`,
    `${counted(counts.started, 'survivor')} started, ${String(counts.finished)} finished, ${String(counts.unfinished)} left unfinished.`,
    `${counted(counts.judged, 'survivor')} judged in total, including ${String(facts.outcomes.filter(({ verdict }) => verdict === 'covered').length)} covered by a test written for another survivor.`,
    `${counted(counts.coveredByPriorPR, 'survivor')} already covered by an open PR (including merged PRs).`,
    counts.unknownApprovedTestCounts ? `Test counts unavailable for ${String(counts.unknownApprovedTestCounts)} approved proposals.` : '',
    `Shipped new tests: ${numberOrUnknown(counts.newTests)}; mutants killed by shipped tests: ${numberOrUnknown(counts.killed)}. Never reached: ${numberOrUnknown(counts.neverReached)}.`,
    '## Needs you', attention(facts), '## Holes closed', list(facts.shipping.map(({ pr, detail, gate }, index) => {
      const time = detail?.openedAt == null ? 'time not recorded' : clockFor(facts).format(detail.openedAt);
      const counts = detail ? ` ${detail.function}: ${counted(detail.mutants, 'mutant')}, opened ${time}; added tests: ${numberOrUnknown(detail.addedTests)}, added lines: ${numberOrUnknown(detail.addedLines)}.` : '';
      return `${shipmentSentence(facts, index, wording)}${counts} ${pr.url} (SonarQube ${gateLabel(gate)}).`;
    })), '## Possible bugs found',
    bugs.length ? bugs.map(({ label, reason, known }) => `### ${label}\n\n${quote(reason)}${known ? `\n\nAlready reported upstream: ${known.note} ${known.url}` : ''}`).join('\n\n') : 'None reported.',
    '## Let go', list(letGo(facts).flatMap(({ verdict, count, reasons }) => [`${String(count)} ${verdict}`, ...reasons])),
    '## Couldn’t close', unclosed(facts), '## What went wrong', problemList.length ? list(problemList) : 'Nothing went wrong.',
    '## Time and proof', `${shift.date}: ${clockFor(facts).format(shift.start)} to ${clockFor(facts).format(facts.finished)} local time (${duration(facts.finished - shift.start)}).`,
    list(timeline.map(({ name, ms }) => `${name}: ${minutes(ms)}`)),
    list(facts.models.map(({ name, calls, elapsedMs, tokens }) => `${name}: ${counted(calls, 'call')}, ${duration(elapsedMs)}, ${Object.keys(tokens).length ? JSON.stringify(tokens) : 'no reported token counts'}.`)),
    `Ledger before the report receipt: ${String(ledger.count)} entries, hash ${ledger.latestHash ? displayHash(ledger.latestHash) : 'none'}. Run \`npm run verify-ledger\` with this shift’s state directory. The final report receipt seals the hashes of the JSON, Markdown, HTML, and night log${facts.nightLogName ? ` (${facts.nightLogName})` : ''}.`,
  ].filter(Boolean).join('\n\n') + '\n');
}
