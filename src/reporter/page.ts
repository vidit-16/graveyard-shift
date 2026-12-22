import { humanFix } from '../night/attention.js';
import { timedRoles } from '../night/time.js';
import { counted, oneLine, previewedPRs } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import { bugVerdicts } from '../reviewer/bug.js';
import { isNightShift } from './edition.js';
import type { Facts } from './facts.js';
import { mutationSentence, mutationSpan } from './notices.js';
import { css } from './page-style.js';
import { assertionValues, inlineCode, plainRows, prose, period } from './page-text.js';
import { accountActions, clockFor, displayHash, escapeHtml as e, gateLabel, numberOrUnknown, bugsNeedingAttention, bugRecords, hasBugProof, legacyBugSummaries, problems, receiptAnchor, reviewDecisions, reviewRejectionSummary, retryPushCommand, reviewablePRs, shipmentHole, unfinishedAction, verificationFailure } from './render.js';

const list = (items: string[]) => items.map((item) => `<li>${item}</li>`).join('');
const ist = 'Asia/Kolkata';
const shiftRange = (clock: Intl.DateTimeFormat, start: number, end: number) => `${clock.format(start)}–${clock.format(end)}`;
const displayIn = (clock: Intl.DateTimeFormat) => (text: string) => prose(text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g,
  (stamp) => Number.isFinite(Date.parse(stamp)) ? clock.format(Date.parse(stamp)) : 'time not recorded'));
const pct = (value: number | null | undefined) => value == null ? 'not measured' : `${String(value)}%`;
const score = ({ shipping, measurement, demo }: Facts) => !demo && shipping.length === 0 && measurement.before?.percent != null
  ? `${pct(measurement.before.percent)} · unchanged (nothing shipped)`
  : `${pct(measurement.before?.percent)} → ${pct(measurement.after?.percent)}`;
type Shipment = Facts['shipping'][number];
const closed = ({ pending, survivors }: Shipment) => !pending && survivors.length > 0;
const lineLocations = (label: string) => label.replace(/\b(\d+):\d+(?:[–-]\d+:\d+)?(?=[:\s)]|$)/g, 'line $1');

function logLink(name: string | undefined, night: boolean) {
  if (!name || name === '.' || name === '..' || /[\\/:\p{Cc}\p{Surrogate}]/u.test(name)) return '';
  return `<a href="./${e(encodeURIComponent(name))}">${night ? 'Night' : 'Shift'} log</a>`;
}

function link(url: string, label: string, allowFile = false) {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const safe = /^(?:https?:\/\/|file:\/\/\/)/i.test(url) &&
    (parsed?.protocol === 'http:' || parsed?.protocol === 'https:' || (allowFile && parsed?.protocol === 'file:' && !parsed.host));
  return safe ? `<a href="${e(url)}">${prose(label)}</a>` : prose(label);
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
  return { text: `Review ${counted(n, 'PR')}: ${known ? `${counted(total, 'line')} total` : 'line count not recorded'}${items.every(closed) ? ', tests only' : ''} — ${minutes(time)}.`,
    detail: showSome(links, 8, linkList, 'PRs') };
}

function pushAction(display: ReturnType<typeof displayIn>, { file, head, reason, sha }: { file: string; head: string; reason: string; sha?: string | null }, remote?: string, local = '') {
  const command = retryPushCommand(remote, sha, head);
  const next = command
    ? `run ${inlineCode(command)} from the shipping checkout`
    : 'rerun shipping (the saved report cannot reconstruct the push command)';
  return { text: `Push failed for ${prose(fileLabel(file))} — ${minutes(1)}.`,
    detail: `${next}. <small>${display(period(oneLine(plainRows(reason))))}${local ? ` ${local}` : ''}</small>` };
}

function needs(facts: Facts, display: ReturnType<typeof displayIn>) {
  const active = facts.accountIssues.filter(({ end }) => end === null);
  const actions: { text: string; detail?: string }[] = accountActions(facts).map(({ title, action, detail }) => ({
    text: `${prose(title)}: ${action.startsWith('run ') ? `run ${inlineCode(action.slice(4))}` : prose(action)} — ${minutes(1)}.`,
    detail: `<small>${display(detail)}</small>`,
  }));
  const attached = new Set(active.flatMap(({ reviews }) => reviews.map(({ key }) => key)));
  const failed = facts.pushFailures ?? [];
  const local = facts.shipping.filter(({ pr, pushError }) => pr.number === null || pushError);
  const shown = new Set<typeof failed[number]>();
  for (const item of local) {
    const failure = failed.find(({ file, head }) => file === item.file && head === item.head);
    if (failure) shown.add(failure);
    const reason = item.pushError ?? failure?.reason;
    actions.push(reason ? pushAction(display, { file: item.file, head: item.head, reason, sha: failure?.sha ?? item.sha }, facts.pushRemote, prLink(item))
      : { text: `Open ${prLink(item)} and ${item.head ? `publish ${inlineCode(item.head)}` : 'check its branch'} if you want a remote PR — ${minutes(1)}.` });
  }
  for (const failure of failed) if (!shown.has(failure)) actions.push(pushAction(display, failure, facts.pushRemote));
  for (const { file, error, dropped, head } of facts.failedShipments) {
    if (failed.some((failure) => failure.file === file && failure.head === head)) continue;
    const reason = error ?? dropped.map(({ reason }) => reason).join('; ');
    if (verificationFailure.test(reason) && dropped.every(({ reason }) => verificationFailure.test(reason))) continue;
    actions.push({ text: `Check shipping for ${prose(fileLabel(file))} — ${minutes(1)}.`, detail: reason ? `<small>${display(period(oneLine(plainRows(reason))))}</small>` : '' });
  }
  for (const item of facts.shipping.filter(({ gate }) => gate === 'failed')) {
    const reason = item.gateReason ?? item.error;
    const sonar = item.sonarUrl ? link(item.sonarUrl, 'SonarQube') : '';
    const detail = [item.repairAttempted ? 'The crew tried one repair; the gate still fails.' : '',
      reason ? display(period(oneLine(plainRows(reason)).replace(/^SonarQube quality gate failed:\s*/i, ''))) : ''].filter(Boolean).join(' ');
    actions.push({ text: `SonarQube failed for ${prose(nameOf(item))}: check ${prLink(item)}${sonar ? ` and ${sonar}` : ''} — ${minutes(sonar ? 2 : 1)}.`, detail: detail ? `<small>${detail}</small>` : '' });
  }
  for (const item of facts.shipping.filter(({ pr, gate, pending, error }) => pr.number !== null && gate !== 'failed' && (pending || error || gate === 'no-verdict'))) {
    actions.push({ text: `Check ${prLink(item)} — ${minutes(1)}.`, detail: `<small>${item.pending ? 'Shipment record is incomplete' : `SonarQube ${e(gateLabel(item.gate))}`}${item.error ? `; ${display(period(oneLine(plainRows(item.error))))}` : '.'}</small>` });
  }
  const prs = reviewablePRs(facts);
  if (prs.length) actions.push(review(prs));
  const unfinished = new Set(facts.leftUnfinished.map(({ key }) => key));
  const proposals = new Map<string, string>();
  for (const { key, label, verdict, reason } of facts.outcomes) {
    if (!attached.has(key) && !unfinished.has(key) && (verdict === 'disputed' || verdict === 'unreviewed')) {
      proposals.set(key, `${display(lineLocations(label))} (${verdict}): ${display(period(oneLine(plainRows(reason))))}`);
    }
  }
  if (proposals.size) actions.push({ text: `Review ${counted(proposals.size, 'waiting proposal')} — ${minutes(10 * proposals.size)}.`, detail: more([...proposals.values()], 1) });
  if (unfinished.size) actions.push({ text: `Pick up ${counted(unfinished.size, 'unfinished survivor')} — ${minutes(10 * unfinished.size)}.`, detail: unfinishedAction(facts) });
  const bugs = bugsNeedingAttention(facts).length;
  if (bugs) actions.push({ text: `<a href="#possible-bugs">Check ${counted(bugs, 'possible bug')}</a> — ${minutes(bugs * 10)}.` });
  const notes = actions.flatMap(({ detail }, i) => detail ? [`<strong>Action ${String(i + 1)}.</strong> ${detail}`] : []);
  return actions.length ? `<aside class="needs"><h2>Needs you</h2><ol>${list(actions.map(({ text }) => text))}</ol>${notes.length
    ? `<details class="action-notes"><summary>Action details</summary><ul>${list(notes)}</ul></details>` : ''}</aside>` : '';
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
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: facts.timeZone });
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
    const date = item.detail?.shippedAt ?? item.detail?.openedAt ?? item.pr.openedAt;
    const where = hole.line === undefined ? '' : ` at line ${String(hole.line)}`;
    const obituary = date != null && Number.isFinite(date) ? `A small bug${where} passed away on ${day.format(date)}.` : `A small bug${where}, caught by a shipped test.`;
    return `<article class="notice"><h3>${prose(name)}</h3><p>${obituary} Survived every existing test.</p><p class="mutation">${text}</p><code class="notice-source" tabindex="0">${code}</code>
<p class="proof">${remembrance}${prLink(item)} · SonarQube ${gate}${item.receiptId ? ` · Receipt ${displayHash(item.receiptId)}` : ''}</p></article>`;
  });
  return cards.length ? `<section class="deaths"><h2>Deaths</h2><p>${night ? 'Until tonight' : 'Before this shift'}, no test would notice if this line broke.</p>${more(cards, 3, true)}</section>` : '';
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

function briefReason(...recorded: (string | null)[]) {
  for (const value of recorded) {
    if (!value) continue;
    const text = oneLine(plainRows(value));
    for (const { index, segment } of sentences.segment(sentenceInput(text))) {
      const original = text.slice(index, index + segment.length).trim();
      const plain = original.replaceAll('`', '');
      if (plain && plain.split(' ').length <= 25) return period(original);
    }
  }
  return '';
}

function shortReason({ verdict, reviewerReason, reason }: Facts['outcomes'][number]) {
  return briefReason(reviewerReason, reason) || (verdict === 'equivalent' ? 'The change gives users the same result.' : 'No realistic use would show the difference.');
}

function harmless(facts: Facts, display: ReturnType<typeof displayIn>) {
  const seen = new Set<string>();
  const entries = facts.outcomes.flatMap((item) => {
    if (item.verdict !== 'equivalent' || seen.has(item.key)) return [];
    seen.add(item.key);
    return [`${display(lineLocations(item.label))}: ${display(shortReason(item))}`];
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
  return { warning, judged, groups: groups.filter(({ count }) => count > 0), line: `${parts.map(({ label, count }) => `${String(count)} ${label}`).join(' + ')} = ${counted(total, 'survivor')} (${String(judged)} judged).` };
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
    `${e(counted(player.count, 'mutant'))} killed by ${player.title ? `the test “${prose(player.title)}”` : 'one test'} in ${prose(nameOf(player.item))}, ${prLink(player.item)}.`));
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
  const wrong = problems({ ...facts, accountIssues: [], outcomes, leftUnfinished,
    pauses: facts.pauses.map((pause) => ({ ...pause, failures: pause.failures.map((failure) => {
      const fix = humanFix(failure.reason);
      return fix && facts.accountIssues.some(({ service, state, start }) => service === fix.service && state === fix.state && start <= pause.start)
        ? { ...failure, reason: 'account access blocked the call' } : failure;
    }) })),
  });
  const measurement = facts.measurement.error;
  if (measurement && !(facts.shipping.length === 0 && measurement === 'No tests shipped; no post-shipment measurement.')) wrong.push(measurement);
  const accounts = problems({ ...facts, pauses: [], waits: [], leftUnfinished: [], incidents: [], pushFailures: [], failedShipments: [], shipping: [], outcomes: [] });
  const { neverReached, unfinished } = facts.counts;
  const gaps = [neverReached ? `${counted(neverReached, 'survivor')} ${neverReached === 1 ? 'was' : 'were'} never reached.` : '',
    unfinished ? `${counted(unfinished, 'survivor')} ${unfinished === 1 ? 'was' : 'were'} unfinished when the shift ended.` : ''].filter(Boolean).join(' ');
  const failures = [...new Set([...accounts, gaps, ...wrong].filter(Boolean))].map((text) => display(text.replace(/^(\d{2}:\d{2}) — Restarted after/, 'Restarted at $1 after')));
  return failures.length ? `<section><h2>What went wrong</h2>${more(failures, 4)}</section>` : '';
}

function whatsNext(facts: Facts, night: boolean) {
  const remaining = facts.outstanding.length;
  if (!remaining) return '';
  const next = facts.next;
  return `<p class="next"><strong>What's next:</strong> ${counted(remaining, 'survivor')} left.${next ? ` The next ${night ? 'night' : 'shift'} starts with <code>${e(next.file)}</code>, ranked by ${prose(next.rankedBy)}.` : ''}</p>`;
}

function leadStory(facts: Facts, clock: Intl.DateTimeFormat) {
  const { shift, counts, demo, calls } = facts;
  const ranked = /^(?:ranked|Scout found) (\d+) survivors?\b/i.exec(facts.analysis)?.[1];
  const waiting = ranked === undefined ? '' : `${counted(Number(ranked), 'survivor')} ${ranked === '1' ? 'was' : 'were'} waiting`;
  const start = Number.isFinite(shift.start) ? clock.format(shift.start) : '';
  const startSentence = waiting ? `${waiting}${start ? ` when work started at ${start}` : ''}.` : start ? `Work started at ${start}.` : '';
  const models = (role: string) => calls.filter((call) => call.role === role && call.status === 'completed' && call.model).map(({ model }) => model);
  const writers = models('writer');
  const reviewers = models('reviewer');
  const workflow = writers.length && reviewers.length && reviewers.every((model) => !writers.includes(model))
    ? 'One model wrote the proposals, code checked the tests, and a different model reviewed the work.' : '';
  const opened = facts.shipping.filter(({ pr }) => pr.number !== null).length;
  const work = [Number.isFinite(counts.judged) ? `judged ${counted(counts.judged, 'survivor')}` : '', demo
    ? `previewed ${counted(demo.previews.length, 'pull request')} without opening ${demo.previews.length === 1 ? 'it' : 'them'}`
    : `opened ${opened ? counted(opened, 'pull request') : 'no pull requests'}`].filter(Boolean).join(' and ');
  return `<div class="story"><p>${[startSentence, workflow, work ? `${demo ? 'The demo' : 'The crew'} ${work}.` : '',
    demo ? 'Nothing was merged.' : 'The crew merged nothing.'].filter(Boolean).map(prose).join(' ')}</p></div>`;
}

function figures(facts: Facts, totals: ReturnType<typeof survivorTotals>, night: boolean) {
  const { counts, demo, shipping, shift, finished } = facts;
  const touched = new Set(shipping.filter(({ pending }) => !pending).map(({ file }) => file));
  const readable = Math.max(0, Math.round((finished - shift.start) / 60_000));
  const elapsed = Number.isFinite(readable) ? `${readable >= 60 ? `${String(Math.floor(readable / 60))} h ` : ''}${String(readable % 60)} min` : 'not recorded';
  const scoreLabel = demo ? 'Projected mutation score with approved tests' : `Mutation score · ${counted(touched.size, 'file')} touched`;
  const verdicts = totals.groups.length ? `<section><h2>How the ${String(totals.judged)} were judged</h2><dl class="verdicts">${totals.groups
    .map(({ label, count }) => `<div><dt>${e(label)}</dt><dd>${String(count)}</dd></div>`).join('')}</dl></section>` : '';
  return `<aside class="figures"><h2>The ${night ? 'night' : 'shift'} in numbers</h2><dl class="numbers">
<div><dt>Survivors judged</dt><dd>${e(numberOrUnknown(counts.judged))}</dd></div>
<div><dt>${demo ? 'Tests approved' : 'Tests shipped'}</dt><dd>${e(numberOrUnknown(demo ? counts.approvedTests : counts.newTests))}</dd></div>
<div><dt>${demo ? 'Mutants killed by approved tests' : 'Mutants killed'}</dt><dd>${e(numberOrUnknown(demo?.killedKeys.length ?? counts.killed))}</dd></div>
<div class="measure"><dt>${e(scoreLabel)}</dt><dd>${e(score(facts))}</dd></div>
<div class="measure"><dt>Time worked (elapsed)</dt><dd>${elapsed}</dd></div>
<div><dt>Never reached</dt><dd>${e(numberOrUnknown(counts.neverReached))}</dd></div>
</dl>${verdicts}</aside>`;
}

function possibleBugs(facts: Facts) {
  const upstreamStatuses = new Set<string | null | undefined>();
  const known = new Set<string>();
  const bugName = ({ key, label }: Facts['outcomes'][number]) => key.startsWith('src/') ? fileLabel(key.split(':')[0] ?? '') : label;
  const run = (outcome: Facts['outcomes'][number]) => {
    const receipt = outcome.receipts?.find(({ id }) => id === outcome.receiptId);
    const anchor = receipt && receiptAnchor(receipt.id);
    return { receipt, link: anchor ? `<a href="#${anchor}">Run receipt</a>.` : '' };
  };
  const issueKey = (name: string, url: string) => JSON.stringify([name, url]);
  const published = new Map((facts.knownIssues ?? []).map((issue) => [issueKey(issue.function, issue.url), issue]));
  const upstream = facts.outcomes.flatMap((outcome) => {
    if (outcome.verdict !== 'known-upstream' || !outcome.upstream || !hasBugProof(outcome)) return [];
    const name = bugName(outcome);
    const key = issueKey(name, outcome.upstream);
    const proof = run(outcome);
    upstreamStatuses.add(proof.receipt?.upstreamStatus);
    const issue = known.has(key) ? undefined : published.get(key);
    known.add(key);
    return [`${prose(name)} — ${link(outcome.upstream, 'Known bug, reported upstream')}: ${prose(period(plainRows(outcome.reason)))} ${proof.link}${issue ? ` ${prose(period(plainRows(issue.note)))}` : ''}`];
  });
  for (const [key, issue] of published) {
    if (!known.has(key)) upstream.push(`${prose(issue.function)} — ${link(issue.url, 'Known bug, reported upstream')}. ${prose(period(plainRows(issue.note)))}`);
  }
  const briefs = bugsNeedingAttention(facts).map(({ outcome, index }) => {
    const { key, verdict, when, promise, reviewerReason, reason } = outcome;
    const older = verdict === 'possible-bug';
    const status = older ? 'not settled (older run)' : verdict === 'bug' && hasBugProof(outcome) ? '' : 'Needs a maintainer';
    const [legacyWhen, legacyPromise] = older ? legacyBugSummaries.get(key) ?? [] : [];
    const proof = run(outcome);
    upstreamStatuses.add(proof.receipt?.upstreamStatus);
    const values = hasBugProof(outcome) && proof.receipt ? assertionValues(proof.receipt.output) : undefined;
    const short = briefReason(reviewerReason, reviewerReason ? null : verdict === 'needs-maintainer' ? reason : null);
    const context = when ?? legacyWhen;
    const expected = promise ?? legacyPromise;
    return `<article aria-describedby="bug-confirmation"><h3>${prose(bugName(outcome))}</h3>${status ? `<p>${status}.</p>` : ''}${context ? `<p>When: ${prose(period(plainRows(context)))}</p>` : ''}${short ? `<p>${prose(short)}</p>` : ''}
${values ? `<p>Expected ${inlineCode(values.expected)}, got ${inlineCode(values.received)}.</p>` : ''}${expected ? `<p>Promise: ${prose(period(plainRows(expected)))}</p>` : ''}
<p>${proof.link || (older ? `<a href="#older-claim-${String(index)}">Archived claim</a> (no run receipt).` : 'No run receipt recorded.')}</p></article>`;
  });
  if (!briefs.length && !upstream.length) return '';
  const unchecked = [...upstreamStatuses].some((status) => status !== 'checked');
  return `<section id="possible-bugs"><h2>Possible bugs</h2>${briefs.length ? `<div class="bug-briefs">${briefs.join('\n')}</div><p class="note" id="bug-confirmation">These findings are not confirmed by the maintainers.</p>` : ''}
${upstream.length ? `<div class="known-bugs"><h3>Known upstream</h3><ul>${list(upstream)}</ul></div>` : ''}${unchecked ? '<p class="note">Upstream was not checked for every finding.</p>' : ''}</section>`;
}

function newTests(facts: Facts) {
  const shipped = facts.shipping.filter((item) => !item.pending && (closed(item) || (item.detail?.addedTests ?? 0) > 0));
  const rows = shipped.flatMap((item) => {
    const { tests, addedTests } = item.detail ?? {};
    const titles = tests?.map(({ title }) => title) ?? [];
    if (addedTests == null || titles.length < addedTests) titles.push(undefined);
    return titles.map((title) => `<tr><td>${inlineCode(nameOf(item))}<br>${title ? prose(title) : 'Test title not recorded'}</td><td>${prLink(item)}${item.gate === 'passed' ? '' : `<br>SonarQube ${e(gateLabel(item.gate))}`}</td></tr>`);
  });
  if (!rows.length) return '';
  const size = Math.ceil(rows.length / Math.min(3, Math.ceil(rows.length / 4)));
  const tables = [];
  for (let i = 0; i < rows.length; i += size) {
    tables.push(`<table aria-label="New tests, part ${String(tables.length + 1)}"><thead><tr><th scope="col">Function and test</th><th scope="col">Pull request</th></tr></thead><tbody>${rows.slice(i, i + size).join('\n')}</tbody></table>`);
  }
  return `<section><h2>The new tests</h2><p>${String(shipped.filter(({ gate }) => gate === 'passed').length)} of ${String(shipped.length)} passed SonarQube (by shipment).</p><div class="test-tables">${tables.join('\n')}</div></section>`;
}

export type NewspaperEdition = { original: string; laidOutOn: number };
export const isHtmlFilename = (name: string) => /^.+\.html$/u.test(name) && !/[<>:"/\\|?*\p{Cc}\p{Surrogate}]/u.test(name);

export function renderPage(input: Facts, edition?: NewspaperEdition): string {
  const facts = { ...input, timeZone: input.timeZone ?? ist };
  const clock = clockFor(facts);
  const display = displayIn(clock);
  const night = isNightShift(facts);
  const zone = facts.timeZone === ist || facts.timeZone === 'Asia/Calcutta' ? 'IST' : facts.timeZone;
  const { target, shift, ledger, nightLogName } = facts;
  const totals = survivorTotals(facts);
  const action = needs(facts, display);
  const wrong = whatWentWrong(facts, display);
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: facts.timeZone });
  const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: facts.timeZone });
  const dateline = Number.isFinite(facts.finished) ? `${weekday.format(facts.finished)}, ${date.format(facts.finished)}` : shift.date;
  const reprint = edition && isHtmlFilename(edition.original) ? `<p>This edition was laid out again on ${date.format(edition.laidOutOn)} from the night's saved results. The numbers and findings are unchanged. <a href="./${e(encodeURIComponent(edition.original))}">Original report</a></p>` : '';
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
<p class="edition"><strong>${night ? 'Night' : 'Day'} Edition · ${e(zone)} · ₹0</strong><time datetime="${e(shift.date)}">${e(dateline)}</time><span>${prose(target)}</span><span>${shiftRange(clock, shift.start, facts.finished)}</span></p></header>
<div class="front"><article class="lead"><h1>${e(frontStory(facts).headline)}</h1>${deck ? `<p class="standfirst">${e(deck)}</p>` : ''}${leadStory(facts, clock)}</article>
${action || wrong ? `<div class="desk">${action}${wrong}</div>` : ''}
${figures(facts, totals, night)}
${notices(facts, night)}</div>
${possibleBugs(facts)}
${newTests(facts)}
<p class="glossary">A mutant is a small deliberate bug. A survivor is one your tests didn't notice.</p>
${facts.demo ? `<section><h2>About the demo</h2><p>Demo — recorded replies, sample library; ${prose(facts.demo.scout)}.</p><ul>${list([...facts.demo.replies, ...facts.demo.previews].map(prose))}</ul></section>` : ''}
${whatsNext(facts, night)}
${scorecard(facts, totals.line, night, clock)}
${!shift.rehearsal && facts.rankingOffReason ? `<p>SonarQube ranking was off: ${display(facts.rankingOffReason)}; survivors were ranked by Git churn and mutation kind.</p>` : ''}
${harmless(facts, display)}
${bugRecords(facts, prose, true)}
<footer>${reprint}${log ? `<p>${log}</p>` : ''}<p>Proof ledger before sealing: ${counted(ledger.count, 'entry', 'entries')}. Latest hash: ${ledger.latestHash ? displayHash(ledger.latestHash) : '<code>none</code>'}.</p>
<p>Verify with <code>npm run verify-ledger</code> using this run's state directory.</p></footer>
</main></body></html>
`;
}
