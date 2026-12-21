import { humanFix } from '../night/attention.js';
import { timedRoles } from '../night/time.js';
import { counted, oneLine, previewedPRs } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import { bugVerdicts } from '../reviewer/bug.js';
import { isNightShift } from './edition.js';
import type { Facts } from './facts.js';
import { mutationSentence, mutationSpan } from './notices.js';
import { accountActions, clockFor, displayHash, escapeHtml as e, gateLabel, numberOrUnknown, bugAttention, bugRecords, problems, reviewDecisions, reviewRejectionSummary, retryPushCommand, reviewablePRs, shipmentHole, unfinishedAction, verificationFailure } from './render.js';

const css = `
:root{font-size:16px;color-scheme:light;--paper:#f3ecdd;--ink:#201b17;--red:#8b1a1a}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.38 Georgia,'Times New Roman',serif;overflow-wrap:anywhere}
main{max-width:72rem;margin-inline:auto;padding:1rem clamp(1rem,3vw,2rem) 2rem}
h1,h2,h3,p,ul,ol,dl,dd{margin:0}
a{color:inherit;text-underline-offset:.16em}
a:focus-visible,summary:focus-visible{outline:2px solid var(--red);outline-offset:3px}
.masthead{text-align:center;font-weight:bold;font-size:clamp(2.4rem,6vw,4.6rem);line-height:1;letter-spacing:-.055em;border-bottom:4px double;padding:.06em 0 .14em}
.edition{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.15rem 1rem;border-bottom:1px solid;padding:.33rem 0;font-size:1rem}
.edition strong{color:var(--red)}
.glossary,.next,.standfirst{margin-top:.5rem;font-size:1rem}
.lead{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:clamp(1rem,4vw,2.8rem);align-items:start;padding:.8rem 0}
.lead:has(> :only-child){grid-template-columns:minmax(0,1fr)}
h1{font-size:clamp(2rem,4.4vw,3.6rem);line-height:1;letter-spacing:-.045em;text-wrap:balance}
h2{font-size:1.55rem;line-height:1.12}h3{font-size:1.12rem;line-height:1.18}
.needs{border-top:2px solid var(--red);padding-top:.35rem;min-width:0}
.needs ol,section ul{padding-left:1.2rem;margin-top:.3rem}
.needs li+li,section li+li{margin-top:.22rem}
.needs small{display:block;font-size:1rem}
.needs .pr-links{list-style:none;padding:0;margin:.12rem 0 0;display:flex;flex-wrap:wrap;gap:.06rem .7rem}
.needs .pr-links li{margin:0}
.numbers{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));border-block:1px solid;margin-top:.75rem}
.numbers div{padding:.45rem .6rem;min-width:0}
.numbers div:nth-child(even){border-inline-start:1px solid}
.numbers div:nth-child(n+3){border-top:1px solid}
.numbers dt,code{font-size:1rem}.numbers dd{font-size:clamp(1rem,1.8vw,1.5rem);font-weight:bold;line-height:1.15;font-variant-numeric:tabular-nums}
section{margin-top:1rem}section h2{margin-bottom:.35rem}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border-top:1px solid;text-align:left;vertical-align:top;padding:.25rem .55rem .25rem 0}
tbody th{width:37%;font-weight:normal;font-variant-numeric:tabular-nums}
tbody tr:last-child{border-bottom:1px solid}
.notices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,21rem),1fr));gap:.45rem}
.notice{border:2px solid var(--ink);padding:.42rem .58rem;min-width:0}
.notice-source{white-space:pre-wrap;overflow-wrap:anywhere}
.notice>.notice-source{display:block;border-bottom:1px solid;padding-bottom:.24rem;margin-bottom:.25rem}
.notice h3{font-weight:bold;font-variant:small-caps}
.notice .proof{font-size:1rem;margin-top:.22rem}
summary{cursor:pointer;font-weight:bold;margin-top:.3rem}
pre{max-inline-size:100%;white-space:pre-wrap;overflow-wrap:anywhere;overflow-x:auto}
code{overflow-wrap:anywhere}
footer{border-top:4px double;margin-top:1rem;padding-top:.4rem;font-size:1rem}
@media(max-width: 54rem){.lead{grid-template-columns:minmax(0,1fr);gap:.7rem}}
`;

const list = (items: string[]) => items.map((item) => `<li>${item}</li>`).join('');
const ist = 'Asia/Kolkata';
const shiftRange = (clock: Intl.DateTimeFormat, start: number, end: number) => `${clock.format(start)}–${clock.format(end)}`;
const inlineCode = (text: string) => `<code>${e(text)}</code>`;
const prose = (text: string) => {
  const chunks = text.split('`');
  const paired = chunks.length - ((chunks.length - 1) % 2);
  return chunks.map((chunk, i) => i % 2 === 0 ? e(chunk) : i < paired ? inlineCode(chunk) : `\u0060${e(chunk)}`).join('');
};
const displayIn = (clock: Intl.DateTimeFormat) => (text: string) => prose(text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g,
  (stamp) => Number.isFinite(Date.parse(stamp)) ? clock.format(Date.parse(stamp)) : 'time not recorded'));
const pct = (value: number | null | undefined) => value == null ? 'not measured' : `${String(value)}%`;
const score = ({ shipping, measurement, demo }: Facts) => !demo && shipping.length === 0 && measurement.before?.percent != null
  ? `${pct(measurement.before.percent)} · unchanged (nothing shipped)`
  : `${pct(measurement.before?.percent)} → ${pct(measurement.after?.percent)}`;
type Shipment = Facts['shipping'][number];
const closed = ({ pending, survivors }: Shipment) => !pending && survivors.length > 0;
const period = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;
const lineLocations = (label: string) => label.replace(/\b(\d+):\d+(?:[–-]\d+:\d+)?(?=[:\s)]|$)/g, 'line $1');

function logLink(name: string | undefined, night: boolean) {
  if (!name || name === '.' || name === '..' || /[\\/:\p{Cc}\p{Surrogate}]/u.test(name)) return '';
  return `<a href="./${e(encodeURIComponent(name))}">${night ? 'Night' : 'Shift'} log</a>`;
}

function link(url: string, label: string, allowFile = false) {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const safe = /^(?:https?:\/\/|file:\/\/\/)/i.test(url) &&
    (parsed?.protocol === 'http:' || parsed?.protocol === 'https:' || (allowFile && parsed?.protocol === 'file:' && !parsed.host));
  return safe ? `<a href="${e(url)}">${e(label)}</a>` : e(label);
}

const nameOf = (item: Shipment) => item.detail?.function ?? fileLabel(item.file);
const prText = (item: Shipment) => item.pr.number === null ? `Local PR for ${nameOf(item)}` : `PR #${String(item.pr.number)}`;
const prLink = (item: Shipment, label = prText(item)) => link(item.pr.url, label, true);
const minutes = (n: number) => `about ${counted(n, 'minute')}`;
const estimate = (lines: number) => Math.max(1, Math.round(lines / 10));

function review(items: Shipment[]) {
  const n = items.length;
  const lines = items.map(({ detail }) => detail?.addedLines ?? null);
  const known = lines.every((count) => count !== null);
  const total = lines.reduce<number>((sum, count) => sum + (count ?? 0), 0);
  const links = items.map((item) => prLink(item, item.pr.number === null ? prText(item) : `#${String(item.pr.number)}`));
  const unknown = lines.filter((count) => count === null).length;
  const time = lines.some((count) => count !== null) ? estimate(total) + unknown : unknown;
  const linkList = (rows: string[]) => `<ul class="pr-links" aria-label="Pull requests">${list(rows)}</ul>`;
  return `Review ${counted(n, 'PR')}: ${known ? `${counted(total, 'line')} total` : 'line count not recorded'}${items.every(closed) ? ', tests only' : ''} — ${minutes(time)}.` +
    showSome(links, 8, linkList, 'PRs');
}

function pushAction(display: ReturnType<typeof displayIn>, { file, head, reason, sha }: { file: string; head: string; reason: string; sha?: string | null }, remote?: string, local = '') {
  const command = retryPushCommand(remote, sha, head);
  const next = command
    ? `run ${inlineCode(command)} from the shipping checkout`
    : 'rerun shipping (the saved report cannot reconstruct the push command)';
  return `Push failed for ${e(fileLabel(file))}: ${next} — ${minutes(1)}.<small>${display(period(oneLine(reason)))}${local ? ` ${local}` : ''}</small>`;
}

function needs(facts: Facts, display: ReturnType<typeof displayIn>) {
  const active = facts.accountIssues.filter(({ end }) => end === null);
  const actions = accountActions(facts).map(({ title, action, detail }) => `${e(title)}: ${action.startsWith('run ') ? `run <code>${e(action.slice(4))}</code>` : e(action)} — ${minutes(1)}.<small>${display(detail)}</small>`);
  const attached = new Set(active.flatMap(({ reviews }) => reviews.map(({ key }) => key)));
  const failed = facts.pushFailures ?? [];
  const local = facts.shipping.filter(({ pr, pushError }) => pr.number === null || pushError);
  const shown = new Set<typeof failed[number]>();
  for (const item of local) {
    const failure = failed.find(({ file, head }) => file === item.file && head === item.head);
    if (failure) shown.add(failure);
    const reason = item.pushError ?? failure?.reason;
    actions.push(reason ? pushAction(display, { file: item.file, head: item.head, reason, sha: failure?.sha ?? item.sha }, facts.pushRemote, prLink(item))
      : `Open ${prLink(item)} and ${item.head ? `publish <code>${e(item.head)}</code>` : 'check its branch'} if you want a remote PR — ${minutes(1)}.`);
  }
  for (const failure of failed) if (!shown.has(failure)) actions.push(pushAction(display, failure, facts.pushRemote));
  for (const { file, error, dropped, head } of facts.failedShipments) {
    if (failed.some((failure) => failure.file === file && failure.head === head)) continue;
    const reason = error ?? dropped.map(({ reason }) => reason).join('; ');
    if (verificationFailure.test(reason) && dropped.every(({ reason }) => verificationFailure.test(reason))) continue;
    actions.push(`Check shipping for ${e(fileLabel(file))} — ${minutes(1)}.${reason ? `<small>${display(period(oneLine(reason)))}</small>` : ''}`);
  }
  for (const item of facts.shipping.filter(({ gate }) => gate === 'failed')) {
    const reason = item.gateReason ?? item.error;
    const sonar = item.sonarUrl ? link(item.sonarUrl, 'SonarQube') : '';
    const detail = [item.repairAttempted ? 'The crew tried one repair; the gate still fails.' : '',
      reason ? display(period(oneLine(reason).replace(/^SonarQube quality gate failed:\s*/i, ''))) : ''].filter(Boolean).join(' ');
    actions.push(`SonarQube failed for ${e(nameOf(item))}: check ${prLink(item)}${sonar ? ` and ${sonar}` : ''} — ${minutes(sonar ? 2 : 1)}.${detail ? `<small>${detail}</small>` : ''}`);
  }
  for (const item of facts.shipping.filter(({ pr, gate, pending, error }) => pr.number !== null && gate !== 'failed' && (pending || error || gate === 'no-verdict'))) {
    actions.push(`Check ${prLink(item)} — ${minutes(1)}.<small>${item.pending ? 'Shipment record is incomplete' : `SonarQube ${e(gateLabel(item.gate))}`}${item.error ? `; ${display(period(oneLine(item.error)))}` : '.'}</small>`);
  }
  const prs = reviewablePRs(facts);
  if (prs.length) actions.push(review(prs));
  const unfinished = new Set(facts.leftUnfinished.map(({ key }) => key));
  const proposals = new Map<string, string>();
  for (const { key, label, verdict, reason } of facts.outcomes) {
    if (!attached.has(key) && !unfinished.has(key) && (verdict === 'disputed' || verdict === 'unreviewed')) {
      proposals.set(key, `${display(lineLocations(label))} (${verdict}): ${display(period(oneLine(reason)))}`);
    }
  }
  if (proposals.size) actions.push(`Review ${counted(proposals.size, 'waiting proposal')} — ${minutes(10 * proposals.size)}.${more([...proposals.values()], 1)}`);
  if (unfinished.size) actions.push(unfinishedAction(facts));
  const bugs = bugAttention(facts);
  return actions.length || bugs ? `<aside class="needs"><h2>Needs you</h2><ol>${list(actions)}${bugs}</ol></aside>` : '';
}

function more(items: string[], first: number, cards = false) {
  const format = (rows: string[]) => cards ? `<div class="notices">${rows.join('\n')}</div>` : `<ul>${list(rows)}</ul>`;
  return showSome(items, first, format);
}

function showSome(items: string[], first: number, format: (rows: string[]) => string, label = '') {
  return (first ? format(items.slice(0, first)) : '') + (items.length > first
    ? `<details><summary>and ${String(items.length - first)} more${label ? ` ${label}` : ''}</summary>${format(items.slice(first))}</details>` : '');
}

function notices(facts: Facts, night: boolean) {
  const used = new Set<string>();
  const seen = new Set<string>();
  const notices = facts.shipping.flatMap((item) => {
    const hole = shipmentHole(facts, item);
    if (!closed(item) || !hole) return [];
    const identity = JSON.stringify([hole.base ?? item.base, hole.key]);
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ item, hole }];
  });
  const oldest = notices.reduce<(typeof notices)[number] | undefined>((first, notice) =>
    notice.hole.year !== undefined && (first?.hole.year === undefined || notice.hole.year < first.hole.year) ? notice : first, undefined);
  const cards = notices.map((notice) => {
    const { item, hole } = notice;
    const name = nameOf(item);
    const sentenceFor = (location = '') => mutationSentence(hole, name, location, prose);
    let text = sentenceFor();
    if (used.has(text) && hole.line !== undefined) text = sentenceFor(` at line ${String(hole.line)}`);
    for (let n = used.size + 1; used.has(text); n++) text = sentenceFor(` (notice ${String(n)})`);
    used.add(text);
    const { source, start, end } = mutationSpan(hole);
    const prefix = hole.line === undefined ? '' : `${String(hole.line)} │ `;
    const span = source.slice(start, end).trimEnd();
    const code = `${prefix}${e(source.slice(0, start).trimStart())}${span ? `<u>${e(span)}</u>` : ''}${e(source.slice(end).trimEnd())}`;
    const remembrance = notice === oldest ? `This line has been here since ${String(oldest.hole.year)}. ` : '';
    const gate = item.gate === 'failed' ? 'failed, see Needs you' : item.gate === 'passed' && item.sha
      ? `passed on ${inlineCode(item.sha.slice(0, 7))}` : e(gateLabel(item.gate));
    return `<article class="notice"><code class="notice-source" tabindex="0">${code}</code><h3>${e(name)}</h3><p class="mutation">${text}</p>
<p class="proof">${remembrance}${prLink(item)} · SonarQube ${gate}${item.receiptId ? ` · Receipt ${displayHash(item.receiptId)}` : ''}</p></article>`;
  });
  return cards.length ? `<section><h2>Holes closed</h2><p>${night ? 'Until tonight' : 'Before this shift'}, no test would notice if this line broke.</p>${more(cards, 3, true)}</section>` : '';
}

export function frontStory(facts: Facts) {
  if (facts.demo) return { headline: `${previewedPRs(facts.demo.previews.length)}.` };
  const n = facts.shipping.length;
  if (facts.counts.killed) return { headline: `${counted(facts.counts.killed, 'mutant')} buried.` };
  if (n) return { headline: `${counted(n, 'test PR')} opened.` };
  const accounts = facts.accountIssues.filter(({ end }) => end === null);
  if (accounts.some(({ state }) => state === 'Signed out' || state === 'Sign-in expired')) return { headline: 'Sign-in needed. No pull requests opened.' };
  if (accounts.length) return { headline: 'An account needs attention. No pull requests opened.' };
  return problems(facts).length || facts.failedShipments.length || facts.pushFailures?.length
    ? { headline: 'A rough shift. No pull requests opened.' }
    : { headline: 'A quiet shift. No pull requests opened.' };
}

const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
const titles = new Set(['St.', 'Mr.', 'Mrs.', 'Ms.', 'Dr.', 'Prof.']);
const isInitial = (word = '') => /^\p{Lu}\.$/u.test(word);

function sentenceInput(text: string) {
  const chunks = text.split('`');
  const masked = chunks.map((chunk, index) => index % 2 === 1 && index < chunks.length - 1
    ? chunk.replace(/[.?!]/g, '_') : chunk).join('`');
  const words = masked.split(' ');
  // ICU handles decimal points and dotted words, but breaks before capitalized names.
  // Mask only the ambiguous punctuation, preserving UTF-16 offsets into the original.
  return words.map((word, index) => {
    const next = words[index + 1] ?? '';
    const nameContinues = /^\p{Lu}/u.test(next);
    const inInitials = isInitial(word) && (isInitial(next) || isInitial(words[index - 1]));
    return nameContinues && (titles.has(word) || inInitials) ? `${word.slice(0, -1)}_` : word;
  }).join(' ');
}

function shortReason({ verdict, reviewerReason, reason }: Facts['outcomes'][number]) {
  for (const recorded of [reviewerReason, reason]) {
    if (!recorded) continue;
    const text = oneLine(recorded);
    for (const { index, segment } of sentences.segment(sentenceInput(text))) {
      const plain = text.slice(index, index + segment.length).trim().replaceAll('`', '');
      if (plain && plain.split(' ').length <= 25) return period(plain);
    }
  }
  return verdict === 'equivalent' ? 'The change gives users the same result.' : 'No realistic use would show the difference.';
}

function harmless(facts: Facts, display: ReturnType<typeof displayIn>) {
  const seen = new Set<string>();
  const entries = facts.outcomes.flatMap((item) => {
    if (item.verdict !== 'equivalent' || seen.has(item.key)) return [];
    seen.add(item.key);
    return [`${e(lineLocations(item.label))}: ${display(shortReason(item))}`];
  });
  return entries.length ? `<section><h2>Harmless (the change makes no difference)</h2>${more(entries, 3)}</section>` : '';
}

const distinctOutcomes = (facts: Facts) => [...new Map(facts.outcomes.map((item) => [item.key, item])).values()];

const verdictLabels = {
  approved: 'approved', covered: 'covered', equivalent: 'equivalent', unrealistic: 'unrealistic',
  'possible-bug': 'not settled (older run)', bug: 'bug', 'known-upstream': 'known bug reported upstream',
  'not-a-bug': 'not a bug', 'needs-maintainer': 'needs a maintainer', 'not-reproduced': 'not reproduced',
  disputed: 'disputed', stubborn: 'stubborn', 'rejected-by-reviewer': 'rejected by reviewer', unreviewed: 'unreviewed',
} satisfies Record<Facts['outcomes'][number]['verdict'], string>;

function survivorTotals(facts: Facts) {
  const outcomes = distinctOutcomes(facts);
  const groups = Object.entries(verdictLabels).map(([verdict, label]) => ({
    label, count: outcomes.filter((item) => item.verdict === verdict).length,
  }));
  const judged = groups.reduce((sum, { count }) => sum + count, 0);
  const unfinished = new Set(facts.leftUnfinished.map(({ key }) => key));
  for (const { key } of outcomes) unfinished.delete(key);
  const total = judged + unfinished.size;
  const recorded = facts.counts.judged + facts.counts.unfinished;
  const warning = judged !== facts.counts.judged || unfinished.size !== facts.counts.unfinished
    ? `Warning: The survivor groups add up to ${String(total)} (${String(judged)} judged and ${String(unfinished.size)} unfinished), but the recorded total is ${String(recorded)} (${String(facts.counts.judged)} judged and ${String(facts.counts.unfinished)} unfinished).`
    : '';
  const parts = [...groups.filter(({ count }) => count > 0), { label: 'unfinished when the shift ended', count: unfinished.size }];
  return { warning, line: `${parts.map(({ label, count }) => `${String(count)} ${label}`).join(' + ')} = ${counted(total, 'survivor')} (${String(judged)} judged).` };
}

export function survivorScorecard(facts: Facts) {
  const shipped = new Set(facts.demo?.killedKeys ?? facts.shipping.filter(closed).flatMap(({ survivors }) => survivors));
  const outcomes = distinctOutcomes(facts);
  const unshipped = outcomes.filter(({ key }) => !shipped.has(key));
  const leftAlone = unshipped.filter(({ verdict }) => verdict === 'unrealistic');
  const harmless = unshipped.filter(({ verdict }) => verdict === 'equivalent').length;
  const bugClaims = unshipped.filter(({ verdict }) => verdict === 'possible-bug' || verdict === 'not-reproduced' || bugVerdicts.some((kind) => kind === verdict)).length;
  const disputed = unshipped.filter(({ verdict }) => verdict === 'disputed' || verdict === 'unreviewed').length;
  return { killed: outcomes.length - unshipped.length, leftAlone, harmless, bugClaims, disputed,
    notKilled: unshipped.length - leftAlone.length - harmless - bugClaims - disputed,
    unfinished: facts.leftUnfinished.length };
}

const hourMs = 3_600_000;
function interruptions(facts: Facts) {
  return [...facts.pauses.filter(({ failures }) => !failures.length || !failures.every(({ reason }) => humanFix(reason)))
    .map(({ start, end, failures }) => ({ start, end: end ?? facts.finished, role: failures[0]?.role, cause: 'provider unavailable' })),
  ...facts.waits.filter(({ phase }) => phase === 'network').map(({ start, end }) => ({ start, end, role: undefined, cause: 'network unavailable' }))]
    .map((pause) => ({ ...pause, start: Math.max(facts.shift.start, pause.start), end: Math.min(facts.finished, pause.end) }))
    .filter(({ start, end }) => end > start).sort((a, b) => a.start - b.start);
}

export function standfirst(facts: Facts, night = isNightShift(facts)) {
  const wickets = survivorScorecard(facts).notKilled;
  const escaped = wickets === 1 ? 'One got away.' : wickets > 1 ? `${String(wickets)} got away.` : '';
  const blocked = facts.accountIssues.some(({ state, end, reviews, writer }) => end === null &&
    (state === 'Signed out' || state === 'Sign-in expired') && (reviews.length > 0 || writer));
  const longest = Math.max(0, ...interruptions(facts).map(({ start, end }) => end - start));
  const context = blocked ? (night ? 'The crew waited at the gate all night. You have the key.' : 'The crew is waiting at the gate. You have the key.')
    : longest >= 2 * hourMs && facts.counts.killed > 0
      ? `Rain stopped play for ${counted(Math.floor(longest / hourMs), 'hour')}. The crew still buried ${String(facts.counts.killed)}.` : '';
  return [context, escaped].filter(Boolean).join(' ');
}

function playerOfTheMatch(shipping: Shipment[]) {
  const deliveries = shipping.map((item) => ({ item,
    tests: item.detail?.tests ?? (item.detail?.addedTests === 1 ? [{ survivors: item.survivors }] : []),
    time: item.detail?.shippedAt ?? item.detail?.openedAt ?? item.pr.openedAt ?? Infinity }));
  const player = deliveries.flatMap(({ item, tests, time }) =>
    tests.map((test) => ({ item, count: new Set(test.survivors).size, time, title: 'title' in test ? test.title : undefined })))
    .sort((a, b) => b.count - a.count || a.time - b.time)[0];
  if (!player || player.count < 2 || deliveries.some(({ item, tests, time }) => {
    const possible = new Set(item.survivors).size;
    return tests.length !== item.detail?.addedTests && (possible > player.count || (possible === player.count && time <= player.time));
  })) return;
  return player;
}

function scorecard(facts: Facts, totals: string, night: boolean, clock: Intl.DateTimeFormat) {
  const display = displayIn(clock);
  const range = (start: number, end: number) => shiftRange(clock, start, end);
  const markupRow = (label: string, html: string) => `<tr><th scope="row">${e(label)}</th><td>${html}</td></tr>`;
  const row = (label: string, plain: string) => markupRow(label, e(plain));
  const hours = ((facts.finished - facts.shift.start) / hourMs).toFixed(1);
  const killed = facts.demo?.killedKeys.length ?? facts.counts.killed;
  const summary = survivorScorecard(facts);
  const wickets = summary.notKilled;
  const decisions = reviewDecisions(facts);
  const rejected = decisions.length ? `<details><summary>${e(reviewRejectionSummary(decisions.length))}</summary><ul>${list(decisions.map(({ label, reason }) =>
    `${display(lineLocations(label))}: ${display(period(reason))}`))}</ul></details>` : '';
  const rows = [row(`Crew ${String(killed)}${wickets >= 10 ? ' all out' : `/${String(wickets)}`} in ${hours} hours`,
    `${counted(facts.counts.judged, 'survivor')} judged. ${counted(killed, 'mutant')} killed by ${facts.demo ? 'approved' : 'shipped'} tests; ${counted(wickets, 'survivor')} tried but not killed.`)];
  if (killed !== summary.killed) rows.push(row('Killed among those judged', counted(summary.killed, 'survivor')));
  if (summary.bugClaims) rows.push(row('Bug claims', `${counted(summary.bugClaims, 'survivor')} had a bug claim recorded.`));
  if (summary.harmless) rows.push(row('Harmless', `${counted(summary.harmless, 'change')} made no difference.`));
  if (summary.leftAlone.length) rows.push(markupRow('Left alone', `${counted(summary.leftAlone.length, 'survivor')} left alone because no realistic use would show the difference.${more(summary.leftAlone.map((item) =>
    `${display(lineLocations(item.label))}: ${display(shortReason(item))}`), 3)}`));
  if (summary.disputed) rows.push(row('Disputed or waiting for review', `${counted(summary.disputed, 'survivor')} still needed a review or a decision.`));
  const shipped = facts.shipping.filter(closed);
  const player = playerOfTheMatch(shipped);
  if (player) rows.push(markupRow('Player of the match',
    `${e(counted(player.count, 'mutant'))} killed by ${player.title ? `the test “${prose(player.title)}”` : 'one test'} in ${e(nameOf(player.item))}, ${prLink(player.item)}.`));
  if (summary.unfinished) rows.push(row('Not out', `${counted(summary.unfinished, 'survivor')} unfinished when the shift ended (not included in the judged total).`));
  const timing = timedRoles.flatMap((role) => {
    const avg = facts.averageRoleMinutes?.[role];
    return avg === undefined ? [] : [`${role} ${avg.toFixed(1)} min${role === 'shipping' ? ' per PR' : ''}`];
  });
  const survivorTiming = timing.filter((part) => !part.startsWith('shipping '));
  const shippingTiming = timing.find((part) => part.startsWith('shipping '));
  if (timing.length) rows.push(row('Average time', `${[survivorTiming.length ? `Per survivor: ${survivorTiming.join(', ')}` : '', shippingTiming].filter(Boolean).join('; ')}.`));
  const halfHour = 30 * 60_000;
  const pauses = interruptions(facts);
  const short = pauses.filter(({ start, end }) => end - start < halfHour);
  for (const { start, end, role, cause } of pauses.filter(({ start, end }) => end - start >= halfHour)) {
    const elapsed = Math.round((end - start) / 60_000);
    const length = [elapsed >= 60 ? counted(Math.floor(elapsed / 60), 'hour') : '', elapsed % 60 ? counted(elapsed % 60, 'minute') : ''].filter(Boolean).join(' ');
    rows.push(row(`Rain stopped play ${range(start, end)}`, `${role ? `The ${role}` : 'The crew'} could not run for ${length} (${cause}).`));
  }
  if (short.length) {
    const breaks = short.map(({ start, end }) => end - start < 60_000 ? `${clock.format(start)}, under a minute` : range(start, end));
    rows.push(row(`Chai breaks: ${String(short.length)} (${breaks.join(', ')})`, 'Short provider or network pauses; the crew carried on.'));
  }
  return `<section><h2>Scorecard of the ${night ? 'night' : 'shift'}</h2><p>${e(totals)}</p><table><thead><tr><th scope="col">On the scorecard</th><th scope="col">What it means</th></tr></thead><tbody>${rows.join('\n')}</tbody></table>${rejected}</section>`;
}

function whatWentWrong(facts: Facts, display: ReturnType<typeof displayIn>) {
  const outcomes = facts.outcomes.map((item) => ({ ...item, label: lineLocations(item.label) }));
  const leftUnfinished = facts.leftUnfinished.map((item) => ({ ...item, key: item.label ? lineLocations(item.label) : lineLocations(item.key),
    label: item.label ? lineLocations(item.label) : '' }));
  const wrong = problems({ ...facts, outcomes, leftUnfinished,
    pauses: facts.pauses.map((pause) => ({ ...pause, failures: pause.failures.map((failure) => {
      const fix = humanFix(failure.reason);
      return fix && facts.accountIssues.some(({ service, state, start }) => service === fix.service && state === fix.state && start <= pause.start)
        ? { ...failure, reason: 'account access blocked the call' } : failure;
    }) })),
  });
  const measurement = facts.measurement.error;
  if (measurement && !(facts.shipping.length === 0 && measurement === 'No tests shipped; no post-shipment measurement.')) wrong.push(measurement);
  const failures = [...new Set(wrong)].map((text) => display(text.replace(/^(\d{2}:\d{2}) — Restarted after/, 'Restarted at $1 after')));
  return `<section><h2>What went wrong</h2>${failures.length ? more(failures, 1) : '<p>Nothing went wrong.</p>'}</section>`;
}

function whatsNext(facts: Facts, night: boolean) {
  const remaining = facts.outstanding.length;
  if (!remaining) return '';
  const next = facts.next;
  return `<p class="next"><strong>What's next:</strong> ${counted(remaining, 'survivor')} left.${next ? ` The next ${night ? 'night' : 'shift'} starts with <code>${e(next.file)}</code>, ranked by ${e(next.rankedBy)}.` : ''}</p>`;
}

export function renderPage(input: Facts): string {
  const facts = { ...input, timeZone: input.timeZone ?? ist };
  const clock = clockFor(facts);
  const display = displayIn(clock);
  const night = isNightShift(facts);
  const zone = facts.timeZone === ist || facts.timeZone === 'Asia/Calcutta' ? 'IST' : facts.timeZone;
  const { target, shift, counts, ledger, nightLogName } = facts;
  const totals = survivorTotals(facts);
  const touched = new Set(facts.shipping.filter(({ pending }) => !pending).map(({ file }) => file));
  const scoreLabel = facts.demo ? 'Projected mutation score with approved tests' : `Mutation score · ${counted(touched.size, 'file')} touched`;
  const action = needs(facts, display);
  const log = logLink(nightLogName, night);
  const deck = standfirst(facts, night);
  const masthead = `The Graveyard Shift${facts.demo ? ' — Demo' : ''}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${masthead} — ${e(target)} · ${e(shift.date)}</title>
<style>${css}</style>
</head>
<body><main>
${totals.warning ? `<p>${e(totals.warning)}</p>` : ''}
<header><p class="masthead">${masthead}</p>
${facts.demo ? `<p>Demo — recorded replies, sample library; ${e(facts.demo.scout)}.</p><ul>${list([...facts.demo.replies, ...facts.demo.previews].map(e))}</ul>` : ''}
<p class="edition"><strong>${night ? 'Night' : 'Day'} Edition · ${e(zone)} · ₹0</strong><span>${e(target)} · <time>${e(shift.date)}</time> · ${shiftRange(clock, shift.start, facts.finished)}</span></p>
<p class="glossary">A mutant is a small deliberate bug. A survivor is one your tests didn't notice.</p></header>
<div class="lead"><div><h1>${e(frontStory(facts).headline)}</h1>${deck ? `<p class="standfirst">${e(deck)}</p>` : ''}
<dl class="numbers">
<div><dt>${facts.demo ? 'Tests approved' : 'Tests shipped'}</dt><dd>${e(numberOrUnknown(facts.demo ? counts.approvedTests : counts.newTests))}</dd></div>
<div><dt>${facts.demo ? 'Mutants killed by approved tests' : 'Mutants killed'}</dt><dd>${e(numberOrUnknown(facts.demo?.killedKeys.length ?? counts.killed))}</dd></div>
<div><dt>${e(scoreLabel)}</dt><dd>${e(score(facts))}</dd></div>
<div><dt>Never reached</dt><dd>${e(numberOrUnknown(counts.neverReached))}</dd></div>
</dl></div>${action}</div>
${whatsNext(facts, night)}
${scorecard(facts, totals.line, night, clock)}
${!shift.rehearsal && facts.rankingOffReason ? `<p>SonarQube ranking was off: ${display(facts.rankingOffReason)}; survivors were ranked by Git churn and mutation kind.</p>` : ''}
${notices(facts, night)}
${harmless(facts, display)}
${bugRecords(facts)}
${whatWentWrong(facts, display)}
<footer>${log ? `<p>${log}</p>` : ''}<p>Proof ledger before sealing: ${counted(ledger.count, 'entry', 'entries')}. Latest hash: ${ledger.latestHash ? displayHash(ledger.latestHash) : '<code>none</code>'}.</p>
<p>Verify with <code>npm run verify-ledger</code> using this run's state directory.</p></footer>
</main></body></html>
`;
}
