import { humanFix } from '../night/attention.js';
import { timedRoles } from '../night/time.js';
import { counted, oneLine } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import { bugVerdicts } from '../reviewer/bug.js';
import { isNightShift } from './edition.js';
import type { Facts, RejectionTime } from './facts.js';
import { mutationSentence, mutationSpan } from './notices.js';
import { css, demoCss } from './page-style.js';
import { assertionValue, assertionValues, functionHeading, inlineCode, noticeCode, operatorChange, plainRows, prose, period, storyTypography, tableCells } from './page-text.js';
import { accountActions, clockFor, closedPRLine, displayHash, escapeHtml as e, gateLabel, numberOrUnknown, bugsNeedingAttention, bugRecords, hasBugProof, legacyBugSummaries, problems, receiptAnchor, reviewDecisions, reviewRejectionSummary, retryPushCommand, reviewablePRs, settledEarlierLine, shipmentHole, unfinishedAction, verificationFailure } from './render.js';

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
const killCount = ({ survivors }: Shipment) => new Set(survivors).size;
const localOnly = ({ demo, shipping }: Facts) => !demo && shipping.length > 0 && shipping.every(({ pr }) => pr.number === null);
const localWithoutSonar = (facts: Facts) => localOnly(facts) && facts.shipping.every(({ gate }) => gate === 'not-run');
const hasNewTests = (item: Shipment) => !item.pending && (closed(item) || (item.detail?.addedTests ?? 0) > 0);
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
  return { text: `<a href="#new-tests">Review ${counted(n, 'PR')}</a>: ${known ? `${counted(total, 'line')} total` : 'line count not recorded'}${items.every(closed) ? ', tests only' : ''} — ${minutes(time)}.`,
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
  const localReview: Shipment[] = [];
  const groupLocal = localOnly(facts);
  for (const item of local) {
    const failure = failed.find(({ file, head }) => file === item.file && head === item.head);
    if (failure) shown.add(failure);
    const reason = item.pushError ?? failure?.reason;
    if (reason) actions.push(pushAction(display, { file: item.file, head: item.head, reason, sha: failure?.sha ?? item.sha }, facts.pushRemote, prLink(item)));
    else if (groupLocal) localReview.push(item);
    else actions.push({ text: `Open ${prLink(item)} and ${item.head ? `publish ${inlineCode(item.head)}` : 'check its branch'} if you want a remote PR — ${minutes(1)}.` });
  }
  if (localReview.length) {
    const label = `Review ${counted(localReview.length, 'local PR')}`;
    const reviewLink = facts.shipping.some(hasNewTests) ? `<a href="#new-tests">${label}</a>` : label;
    const branches = localReview.map((item) => `${prLink(item)}: ${item.head ? inlineCode(item.head) : 'branch name not recorded'}.`);
    actions.push({ text: `${reviewLink} — ${minutes(localReview.length)}.`,
      detail: `To publish, push the branches from the shipping checkout and open pull requests on GitHub.<ul>${list(branches)}</ul>` });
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

type Hole = Facts['holes'][number];
type OperatorChange = NonNullable<ReturnType<typeof operatorChange>>;

function noticeChoice<Group, H extends Hole>(group: Group, hole: H) {
  return { group, hole, change: operatorChange(hole.original, hole.mutation) };
}

function promotedNotices<T extends ReturnType<typeof noticeChoice>>(choices: T[]) {
  const used = new Set<T['group']>();
  return ['ArithmeticOperator', 'EqualityOperator', 'LogicalOperator'].flatMap((kind) => {
    const choice = choices.find(({ group, hole, change }) => !used.has(group) && change?.short &&
      (hole.mutator ?? hole.key.split(':').at(-2)) === kind);
    if (!choice || !choice.change) return [];
    used.add(choice.group);
    return [{ ...choice, change: choice.change }];
  });
}

function shipmentNotices(facts: Facts) {
  const shipments = facts.shipping.filter(closed);
  const promoted = promotedNotices(shipments.flatMap((item) => facts.holes
    .filter(({ key, base }) => (base === undefined || base === item.base) && item.survivors.includes(key))
    .map((hole) => noticeChoice(item, hole))));
  const used = new Set(promoted.map(({ group }) => group));
  // Stable sort keeps the recorded shift order for equally successful shipments.
  const rest = shipments.filter((item) => !used.has(item)).sort((a, b) => killCount(b) - killCount(a)).flatMap((item) => {
    const hole = shipmentHole(facts, item);
    return hole ? [noticeChoice(item, hole)] : [];
  });
  return { promoted, ordered: [...promoted, ...rest] };
}

function operatorHeadline({ before, after }: OperatorChange) {
  return `<p class="operator-change">${inlineCode(before)} became ${inlineCode(after)}</p>`;
}

function noticeLine(hole: Hole, change?: OperatorChange) {
  return hole.line === undefined ? undefined : hole.line + (change?.lineOffset ?? 0);
}

function noticeSource(hole: Hole, change?: OperatorChange) {
  const line = noticeLine(hole, change);
  if (change) {
    const { before, prefix, suffix } = change;
    return noticeCode(prefix + before + suffix, prefix.length, prefix.length + before.length, line);
  }
  const { source, start, end } = mutationSpan(hole);
  return noticeCode(source, start, end, line);
}

function noticeTest(title: string) {
  return title ? `Caught by the test “${prose(oneLine(title))}”.` : 'Caught by a test whose name was not recorded.';
}

function noticeTestTitle(facts: Facts, item: Shipment, key: string) {
  const titles = new Set(item.detail?.tests?.flatMap(({ title, survivors }) => title?.trim() && survivors.includes(key) ? [title] : []));
  if (titles.size) return titles.size === 1 ? [...titles][0] : undefined;
  return facts.holes.find((hole) => hole.key === key && (hole.base === undefined || hole.base === item.base))?.testTitle;
}

function demoDeaths(facts: Facts, night: boolean) {
  const choices = facts.demo?.approvals?.flatMap(({ preview, holes }) => holes
    .map((hole) => noticeChoice(preview, hole))) ?? [];
  const promoted = promotedNotices(choices);
  const picked = new Set(promoted.map(({ hole }) => hole));
  const cards = [...promoted, ...choices.filter(({ hole }) => !picked.has(hole))].map(({ group: preview, hole, change }) => {
    const { functionName, file, testTitle } = hole;
    const line = noticeLine(hole, change);
    const name = functionName ?? (file ? fileLabel(file) : hole.label);
    const where = line === undefined ? '' : ` at line ${String(line)}`;
    const test = testTitle ? `Caught by the test “${prose(oneLine(testTitle))}”.` : 'Caught by an approved test; the individual test name was not recorded.';
    return `<article class="notice"><h3>${functionHeading(name)}</h3>${change ? operatorHeadline(change) : ''}<p>A small bug${where}, caught by an approved test.</p><p class="mutation">${test}</p>${noticeSource(hole, change)}
<p class="proof">Preview only, no PR opened · ${inlineCode(preview)}</p></article>`;
  });
  const next = whatsNext(facts, night);
  return cards.length ? `<section class="deaths"><h2>Deaths</h2><p>Before the demo, no test would notice if ${cards.length === 1 ? 'this line broke' : 'any of these lines broke'}.</p>${more(cards, 3, true)}${next}</section>`
    : next ? `<div class="deaths">${next}</div>` : '';
}

function deaths(facts: Facts, night: boolean, notices: ReturnType<typeof shipmentNotices>['ordered']) {
  if (facts.demo) return demoDeaths(facts, night);
  const shortLocal = localOnly(facts);
  const noSonar = localWithoutSonar(facts);
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: facts.timeZone });
  const used = new Set<string>();
  const oldest = notices.reduce<(typeof notices)[number] | undefined>((first, notice) =>
    notice.hole.year !== undefined && (first?.hole.year === undefined || notice.hole.year < first.hole.year) ? notice : first, undefined);
  const cards = notices.map((notice, index) => {
    const { group: item, hole, change } = notice;
    const name = nameOf(item);
    const line = noticeLine(hole, change);
    const title = change ? noticeTestTitle(facts, item, hole.key) ?? '' : hole.testTitle ?? '';
    let text = noticeTest(title);
    if (!change) {
      const sentenceFor = (location = '') => mutationSentence(hole, name, location, prose);
      text = sentenceFor();
      if (used.has(text) && line !== undefined) text = sentenceFor(` at line ${String(line)}`);
      for (let n = used.size + 1; used.has(text); n++) text = sentenceFor(` (notice ${String(n)})`);
      used.add(text);
      if (title && !text.startsWith('Caught by the test')) text += ` ${noticeTest(title)}`;
    }
    const remembrance = notice === oldest ? `This line has been here since ${String(oldest.hole.year)}. ` : '';
    const gate = item.gate === 'failed' ? 'failed, see Needs you' : e(gateLabel(item.gate));
    const date = item.detail?.shippedAt ?? item.detail?.openedAt ?? item.pr.openedAt;
    const where = line === undefined ? '' : ` at line ${String(line)}`;
    const dated = date != null && Number.isFinite(date) ? day.format(date) : '';
    const opening = `A small bug${where} passed away on ${dated}.`;
    const obituary = !dated ? `A small bug${where}, caught by a shipped test.` : index % 3 === 1
      ? `${line === undefined ? 'A small bug' : `Line ${String(line)}&#39;s bug`} was laid to rest on ${dated}.`
      : index % 3 === 2 ? `On ${dated}${where ? `,${where},` : ','} a small bug died.` : opening;
    const others = [...new Set(item.survivors)].filter((key) => key !== hole.key);
    const sameTest = change && title.trim() && others.every((key) => noticeTestTitle(facts, item, key) === title);
    const otherKills = !others.length ? '' : !change ? ` The shipment caught ${counted(others.length, 'other mutant')}.`
      : sameTest ? ` The same test caught ${counted(others.length, 'other mutant')}.` : ` Buried with ${counted(others.length, 'other')}.`;
    const linkedPr = prLink(item, shortLocal ? 'Local PR' : undefined);
    const pr = index === 0 ? `In lieu of flowers, review ${linkedPr}.` : linkedPr;
    return `<article class="notice"><h3>${functionHeading(name)}</h3>${change ? operatorHeadline(change) : ''}<p>${obituary}${change ? '' : ` Survived every existing test.${otherKills}`}</p><p class="mutation">${text}${change ? otherKills : ''}</p>${noticeSource(hole, change)}
<p class="proof">${remembrance}${pr}${noSonar || item.gate === 'passed' ? '' : ` · SonarQube ${gate}`}</p></article>`;
  });
  const proof = notices.map(({ group: item }) => {
    const commit = item.gate === 'passed' && item.sha ? ` on ${inlineCode(item.sha.slice(0, 7))}` : '';
    return `${prose(nameOf(item))} (${prose(shortLocal ? 'Local PR' : prText(item))})${noSonar ? '' : ` · SonarQube ${e(gateLabel(item.gate))}${commit}`}${item.receiptId ? ` · Receipt ${displayHash(item.receiptId)}` : ''}`;
  });
  const next = whatsNext(facts, night);
  return cards.length ? `<section class="deaths"><h2>Deaths</h2><p>${night ? 'Until tonight' : 'Before this shift'}, no test would notice if ${cards.length === 1 ? 'this line broke' : 'any of these lines broke'}.</p>${more(cards, 3, true)}<details><summary>Proof for every notice</summary><ul>${list(proof)}</ul></details>${next}</section>`
    : next ? `<div class="deaths">${next}</div>` : '';
}

export function frontStory(facts: Facts) {
  if (facts.demo) {
    const killed = facts.demo.killedKeys.length;
    return { headline: killed ? `${counted(killed, 'mutant')} caught.` : 'No mutants caught.' };
  }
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

// A recorded reason can quote a JavaScript regex without backticks. Mask sentence
// punctuation inside bounded literals, including escapes and character classes.
const regexLiteral = /(^|[\s(=;])\/(?:\\\S|\[(?:\\\S|[^\]\\])*\]|[^/\s[\\]){1,220}\/[dgimsuvy]*(?=$|[\s),.;:!?])/g;

function sentenceInput(text: string) {
  const chunks = text.split('`');
  const masked = chunks.map((chunk, index) => index % 2 === 1
    ? chunk.replace(/[.?!]/g, '_')
    : chunk.replace(regexLiteral, (literal) => literal.replace(/[.?!]/g, '_'))).join('`');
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
  const recorded = oneLine(plainRows(reviewerReason || reason));
  const first = sentences.segment(sentenceInput(recorded)).containing(0)?.segment ?? '';
  const firstText = recorded.slice(0, first.length);
  const hasBareRegex = [...firstText.matchAll(regexLiteral)].length > 0;
  const cutIsUnsafe = firstText.split('`').length % 2 === 0 || (hasBareRegex && firstText.trim().split(' ').length > 25);
  return (!cutIsUnsafe && briefReason(reviewerReason, reason)) || (verdict === 'equivalent' ? 'The change gives users the same result.' : 'No realistic use would show the difference.');
}

function harmless(facts: Facts, display: ReturnType<typeof displayIn>) {
  const seen = new Set<string>();
  const entries = facts.outcomes.flatMap((item) => {
    if (item.verdict !== 'equivalent' || seen.has(item.key)) return [];
    seen.add(item.key);
    return [`${display(lineLocations(item.label))}: ${display(shortReason(item))}`];
  });
  return entries.length ? `<section><h2>Harmless (the change makes no difference)</h2><details><summary>${counted(entries.length, 'harmless change')}</summary>${more(entries, 3)}</details></section>` : '';
}

const distinctOutcomes = (facts: Facts) => [...new Map(facts.outcomes.map((item) => [item.key, item])).values()];

const verdictLabels = {
  approved: 'approved', covered: 'covered', equivalent: 'equivalent', unrealistic: 'unrealistic',
  'possible-bug': 'not settled (older run)', bug: 'bug', 'known-upstream': 'known bug reported upstream',
  'not-a-bug': 'not a bug', 'needs-maintainer': 'needs a maintainer', 'not-reproduced': 'not reproduced',
  disputed: 'disputed', stubborn: 'stubborn', 'rejected-by-reviewer': 'rejected by reviewer', unreviewed: 'unreviewed',
} satisfies Record<Facts['outcomes'][number]['verdict'], string>;

const plainVerdicts = {
  approved: 'new test written', covered: 'caught by another new test', equivalent: 'harmless, no difference',
  unrealistic: 'no realistic use', 'possible-bug': 'possible bug, not settled', bug: 'possible bug',
  'known-upstream': 'known bug, reported upstream', 'not-a-bug': 'not a bug', 'needs-maintainer': 'needs a maintainer to decide',
  'not-reproduced': 'reported bug did not reproduce', disputed: 'still disputed', stubborn: 'no test passed verification',
  'rejected-by-reviewer': 'turned down by the Reviewer', unreviewed: 'no review decision',
} satisfies Record<keyof typeof verdictLabels, string>;

function survivorTotals(facts: Facts) {
  const outcomes = distinctOutcomes(facts);
  const groups = Object.entries(verdictLabels).map(([verdict, label]) => ({
    label, plain: plainVerdicts[verdict as keyof typeof verdictLabels], count: outcomes.filter((item) => item.verdict === verdict).length,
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
  if (facts.demo) return `Demo: ${counted(facts.demo.previews.length, 'pull request')} previewed, none opened.`;
  const wickets = survivorScorecard(facts).notKilled;
  const escaped = wickets === 1 ? 'One got away' : wickets > 1 ? `${String(wickets)} got away` : '';
  const { neverReached } = facts.counts;
  const unreached = neverReached > 0 ? `${String(neverReached)} ${neverReached === 1 ? 'was' : 'were'} never reached` : '';
  const survivors = [escaped, unreached].filter(Boolean).join(', and ');
  const blocked = facts.accountIssues.some(({ state, end, reviews, writer }) => end === null &&
    (state === 'Signed out' || state === 'Sign-in expired') && (reviews.length > 0 || writer));
  const longest = Math.max(0, ...interruptions(facts).map(({ start, end }) => end - start));
  const context = blocked ? (night ? 'The crew waited at the gate all night. You have the key.' : 'The crew is waiting at the gate. You have the key.')
    : longest >= 2 * hourMs && facts.counts.killed > 0
      ? `Rain stopped play for ${counted(Math.floor(longest / hourMs), 'hour')}. The crew still buried ${String(facts.counts.killed)}.` : '';
  return [context, survivors ? `${survivors}.` : ''].filter(Boolean).join(' ');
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
  const settled = settledEarlierLine(facts.counts);
  if (settled) {
    const closedPRs = closedPRLine(facts.counts.leftAloneByClosedPR);
    if (closedPRs) rows.push(row('Closed pull requests', closedPRs));
    rows.push(row('Settled earlier', settled));
  }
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
  return `<section><h2>Scorecard of the ${night ? 'night' : 'shift'}</h2><details><summary>${counted(facts.counts.judged, 'survivor')} judged</summary><p>${e(totals)}</p><table class="scorecard"><thead><tr><th scope="col">On the scorecard</th><th scope="col">What it means</th></tr></thead><tbody>${rows.join('\n')}</tbody></table>${rejected}</details></section>`;
}

const shippingHttp = /^(?:ship stopped: (?:exit \d+: )?|(?<step>(?:pr-opened|pushed|labelled):(?<file>[^:]+)): )GitHub returned HTTP (?<status>[45]\d\d)\.?$/;

function incidentLines(facts: Facts, problemsInOrder: string[]) {
  const clock = clockFor(facts);
  const incidents = new Map<string, { text: string; at: string; copy: string; retried: boolean }[]>();
  const recorded = facts.incidents.map((incident) => typeof incident === 'string' ? { time: 0, text: incident } : incident)
    .sort((a, b) => (a.time || Infinity) - (b.time || Infinity));
  for (const { time, text } of recorded) {
    const fields = shippingHttp.exec(text)?.groups;
    const { step, file, status } = fields ?? {};
    const nextPhase = time && fields && facts.phaseSpans.find(({ start, phase }) => start >= time && (phase === 'ship' || phase === 'scan' || phase === 'write'));
    const retried = Boolean(time && fields && (file ? recorded.some((later) => later.time > time && later.text.startsWith(`${step ?? ''}: `)) ||
      (step?.startsWith('pr-opened:') && facts.shipping.some((item) => item.file === file && item.pr.number !== null &&
        (item.detail?.openedAt ?? item.pr.openedAt ?? -Infinity) > time)) : nextPhase && nextPhase.phase === 'ship'));
    const at = time && Number.isFinite(time) ? clock.format(time) : '';
    const key = `${at ? `${at} — ` : ''}${text}`;
    const entries = incidents.get(key) ?? [];
    entries.push({ text, at, copy: fields ? `GitHub returned HTTP ${status ?? ''} while a PR was being shipped.` : text, retried });
    incidents.set(key, entries);
  }
  const lines: { key: string; copy: string; times: string[]; retried?: boolean }[] = [];
  const seen = new Set<string>();
  for (const problem of problemsInOrder) {
    const incident = incidents.get(problem)?.shift();
    const previous = lines.at(-1);
    if (incident) {
      const { text, at, copy, retried } = incident;
      if (at && previous?.times.length && previous.key === text) {
        previous.times.push(at);
        previous.retried ||= retried;
      } else lines.push({ key: text, copy, times: at ? [at] : [], retried });
    } else if (!seen.has(problem)) {
      seen.add(problem);
      lines.push({ key: problem, copy: problem, times: [] });
    }
  }
  const timesList = new Intl.ListFormat('en-GB');
  return lines.map(({ copy, times, retried }) => {
    const at = timesList.format(times);
    if (at && copy.startsWith('Restarted after')) return `Restarted at ${at}${copy.slice('Restarted'.length)}`;
    return `${at ? `${at} — ` : ''}${copy}${retried ? ' The crew tried again.' : ''}`;
  });
}

function whatWentWrong(facts: Facts, display: ReturnType<typeof displayIn>, checkNote: string) {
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
  const failures = incidentLines(facts, [...accounts, gaps, checkNote, ...wrong].filter(Boolean)).map((text) => display(text
    .replace(/(?:Writer stopped early: )?Tirion reached --max-model-requests without changing files\b/g,
      'the Writer used all its model requests before finding an answer')));
  return failures.length ? `<section><h2>What went wrong</h2>${more(failures, 4)}</section>` : '';
}

function whatsNext(facts: Facts, night: boolean) {
  const { neverReached, unfinished } = facts.counts;
  const remaining = [neverReached ? `${counted(neverReached, 'survivor')} never reached` : '',
    unfinished ? `${neverReached ? String(unfinished) : counted(unfinished, 'survivor')} unfinished` : ''].filter(Boolean).join(' and ');
  if (!remaining && !facts.next) return '';
  const next = facts.next;
  return `<p class="next"><strong>What's next:</strong>${remaining ? ` ${remaining}.` : ''}${next ? ` The next ${night ? 'night' : 'shift'} starts with <code>${e(next.file)}</code>${facts.demo ? '' : `, ranked by ${prose(next.rankedBy)}`}.` : ''}</p>`;
}

function bestMoment(facts: Facts, clock: Intl.DateTimeFormat, rejectionTimes: readonly RejectionTime[]) {
  const priority = ['bug', 'known-upstream', 'approved'];
  const recordedTime = (time: number | undefined) => Number.isFinite(time) ? time ?? Infinity : Infinity;
  const candidate = facts.outcomes.flatMap((outcome) => {
    const rank = priority.indexOf(outcome.verdict);
    // The attempt number is required: the legacy summary does not identify which attempt was rejected.
    const first = outcome.rejections.find((text) => text.startsWith('Attempt 1: Reviewer rejected:'));
    if (rank === -1 || first === undefined) return [];
    const reason = first.slice('Attempt 1: Reviewer rejected:'.length).trim();
    return [{ outcome, rank, reason, time: recordedTime(outcome.time) }];
  }).sort((a, b) => a.rank - b.rank || a.time - b.time)[0];
  if (!candidate) return;
  const { outcome, reason, time } = candidate;
  const name = outcome.key.startsWith('src/') ? fileLabel(outcome.key.split(':')[0] ?? '') : lineLocations(outcome.label);
  const proposal = outcome.reviewRejections?.some((text) => text.trim() === reason) ? 'a test' : 'the first proposal';
  const rejectedAt = recordedTime(rejectionTimes.find(({ key }) => key === outcome.key)?.time);
  const reviewerAt = (at: number) => Number.isFinite(at) ? `At ${clock.format(at)} the Reviewer` : 'The Reviewer';
  const failingRun = hasBugProof(outcome) ? ' and a failing run' : '';
  const [returned, verdict] = outcome.verdict === 'bug'
    ? [`a possible bug${failingRun}`, 'accepted it as a possible bug']
    : outcome.verdict === 'known-upstream'
      ? [`a bug claim${failingRun}`, 'marked it as already reported upstream']
      : ['a test', 'approved it'];
  const intro = `${reviewerAt(rejectedAt)} turned down ${proposal} for `;
  const rest = [`The Writer went back and returned with ${returned}.`, `${reviewerAt(time)} ${verdict}.`];
  if (outcome.verdict === 'bug') rest.push('The maintainers have not confirmed it.');
  return { intro, name, rest };
}

const words = new Intl.Segmenter('en', { granularity: 'word' });

function leadStory(facts: Facts, clock: Intl.DateTimeFormat, rejectionTimes: readonly RejectionTime[],
  first: ReturnType<typeof shipmentNotices>['promoted'][number] | undefined) {
  const { shift, counts, demo, calls } = facts;
  const ranked = /^(?:ranked|Scout found) (\d+) survivors?\b/i.exec(facts.analysis)?.[1];
  const waiting = ranked === undefined ? '' : `${counted(Number(ranked), 'survivor')} ${ranked === '1' ? 'was' : 'were'} waiting`;
  const start = Number.isFinite(shift.start) ? clock.format(shift.start) : '';
  const startSentence = waiting ? `${start ? `When work started at ${start}` : 'When work started'}, ${waiting}.` : start ? `Work started at ${start}.` : '';
  const models = (role: string) => calls.filter((call) => call.role === role && call.status === 'completed' && call.model).map(({ model }) => model);
  const writers = models('writer');
  const reviewers = models('reviewer');
  const workflow = writers.length && reviewers.length && reviewers.every((model) => !writers.includes(model))
    ? 'One model wrote the proposals, code checked the tests, and a different model reviewed the work.' : '';
  const opened = facts.shipping.filter(({ pr }) => pr.number !== null).length;
  const work = [Number.isFinite(counts.judged) ? `judged ${counted(counts.judged, 'survivor')}` : '', demo
    ? `previewed ${counted(demo.previews.length, 'pull request')} without opening ${demo.previews.length === 1 ? 'it' : 'them'}`
    : `opened ${opened ? counted(opened, 'pull request') : 'no pull requests'}`].filter(Boolean).join(' and ');
  const lead = [startSentence, workflow, work ? `${demo ? 'The demo' : 'The crew'} ${work}.` : '',
    demo ? 'Nothing was merged.' : 'The crew merged nothing.'].filter(Boolean);
  const example = !demo && first ? `In ${inlineCode(nameOf(first.group)).replace('<code>', '<code data-story-function>')}, a ${inlineCode(first.change.before)} could become a ${inlineCode(first.change.after)} and every existing test still passed.` : '';
  const caught = example && first?.group.gate === 'passed';
  const moment = bestMoment(facts, clock, rejectionTimes);
  const short = demo && [...words.segment([...lead, ...(moment ? [`${moment.intro}${moment.name}.`, ...moment.rest] : [])].join(' '))].filter(({ isWordLike }) => isWordLike).length < 60;
  const momentHtml = moment ? `<p class="best-moment">${prose(moment.intro)}<span data-story-function>${prose(moment.name)}</span>. ${moment.rest.map(prose).join(' ')}</p>` : '';
  const story = `${caught ? `<p>${example} A new test now catches it.</p>` : ''}<p>${lead.map(prose).join(' ')}${example && !caught ? ` ${example}` : ''}</p>${momentHtml}`;
  return `<div class="story${short ? ' story--short' : ''}">${storyTypography(story)}</div>
<p class="glossary">A mutant is a small deliberate bug. A survivor is one your tests didn't notice.</p>`;
}

function figures(facts: Facts, totals: ReturnType<typeof survivorTotals>, night: boolean) {
  const { counts, demo, shipping, shift, finished } = facts;
  const touched = new Set(shipping.filter(({ pending }) => !pending).map(({ file }) => file));
  const readable = Math.max(0, Math.round((finished - shift.start) / 60_000));
  const elapsed = Number.isFinite(readable) ? `${readable >= 60 ? `${String(Math.floor(readable / 60))} h ` : ''}${String(readable % 60)} min` : 'not recorded';
  const scoreLabel = demo ? 'Projected mutation score with approved tests' : `Mutation score · ${counted(touched.size, 'file')} touched`;
  const verdicts = totals.groups.length ? `<section><h2>How the ${String(totals.judged)} were judged</h2><dl class="verdicts">${totals.groups
    .map(({ plain, count }) => `<div><dt>${e(plain)}</dt><dd>${String(count)}</dd></div>`).join('')}</dl></section>` : '';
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
  const upstreamStatuses: (string | null | undefined)[] = [];
  const linked = new Set<string>();
  const bugName = ({ key, label }: Facts['outcomes'][number]) => key.startsWith('src/') ? fileLabel(key.split(':')[0] ?? '') : label;
  const run = (outcome: Facts['outcomes'][number]) => {
    const receipt = outcome.receipts?.find(({ id }) => id === outcome.receiptId);
    const anchor = receipt && receiptAnchor(receipt.id);
    return { receipt, link: anchor ? `<a href="#${anchor}">Run receipt</a>.` : '' };
  };
  const published = facts.knownIssues ?? [];
  const upstream = facts.outcomes.flatMap((outcome) => {
    if (outcome.verdict !== 'known-upstream' || !outcome.upstream || !hasBugProof(outcome)) return [];
    const name = bugName(outcome);
    const proof = run(outcome);
    upstreamStatuses.push(proof.receipt?.upstreamStatus);
    const label = 'Known bug, reported upstream';
    const report = linked.has(outcome.upstream) ? label : link(outcome.upstream, label);
    linked.add(outcome.upstream);
    return [`${prose(name)} — ${report}: ${prose(period(plainRows(outcome.reason)))} ${proof.link}`];
  });
  const briefs = bugsNeedingAttention(facts).map(({ outcome, index }) => {
    const { key, verdict, when, promise, reviewerReason, reason } = outcome;
    const older = verdict === 'possible-bug';
    const status = older ? 'not settled (older run)' : verdict === 'bug' && hasBugProof(outcome) ? '' : 'Needs a maintainer';
    const [legacyWhen, legacyPromise] = older ? legacyBugSummaries.get(key) ?? [] : [];
    const proof = run(outcome);
    upstreamStatuses.push(proof.receipt?.upstreamStatus);
    const values = hasBugProof(outcome) && proof.receipt ? assertionValues(proof.receipt.output) : undefined;
    const short = briefReason(reviewerReason, reviewerReason ? null : verdict === 'needs-maintainer' ? reason : null);
    const context = when ?? legacyWhen;
    const expected = promise ?? legacyPromise;
    const fromTable = expected && tableCells(expected);
    const docsSay = fromTable ? 'The docs&#39; table says:' : 'The docs say:';
    return `<article aria-describedby="bug-confirmation"><h3>${functionHeading(bugName(outcome))}</h3>${status ? `<p>${status}.</p>` : ''}${context ? `<p>When: ${prose(period(plainRows(context)))}</p>` : ''}${short ? `<p>${prose(short)}</p>` : ''}
${values ? `<p class="assertion-line">Expected ${assertionValue(values.expected)}</p><p class="assertion-line">Got ${assertionValue(values.received)}</p>` : ''}${expected ? `<p>${docsSay} ${prose(period(plainRows(expected)))}</p>` : ''}
<p>${proof.link || (older ? `<a href="#older-claim-${String(index)}">Archived claim</a> (no run receipt).` : 'No run receipt recorded.')}</p></article>`;
  });
  const restrictRelated = !facts.demo && facts.shipping.every(({ pr }) => pr.number === null);
  const judgedNames = restrictRelated ? new Set(facts.outcomes.map(bugName)) : undefined;
  const hasFinding = briefs.length > 0 || upstream.length > 0;
  const related: string[] = [];
  for (const issue of published) {
    if (judgedNames && (!hasFinding || !judgedNames.has(issue.function))) continue;
    const settled = facts.outcomes.some((outcome) => outcome.verdict === 'known-upstream' &&
      outcome.upstream === issue.url && bugName(outcome) === issue.function && hasBugProof(outcome));
    if (settled) continue;
    const label = 'Related upstream report';
    const note = prose(period(plainRows(issue.note)));
    related.push(`${prose(issue.function)} — ${linked.has(issue.url) ? label : link(issue.url, label)}. ${note}`);
    linked.add(issue.url);
  }
  // A legacy claim without a receipt does not record whether a check failed.
  const unchecked = upstreamStatuses.filter((status) => status === 'upstream not checked').length;
  const checkNote = unchecked ? `The upstream check did not finish for ${String(unchecked)} of ${counted(upstreamStatuses.length, 'finding')}.` : '';
  const html = briefs.length || upstream.length || related.length ? `<section id="possible-bugs"><h2>Possible bugs</h2>${briefs.length ? `<p class="note" id="bug-confirmation">Not confirmed by the maintainers.</p><div class="bug-briefs">${briefs.join('\n')}</div>` : ''}
${upstream.length ? `<div class="known-bugs"><h3>Known upstream</h3><ul>${list(upstream)}</ul></div>` : ''}${related.length ? `<div class="known-bugs"><h3>Related reports</h3><ul>${list(related)}</ul></div>` : ''}${checkNote ? `<p class="note">${checkNote}</p>` : ''}</section>` : '';
  return { html, checkNote };
}

function newTests(facts: Facts) {
  const shipped = facts.shipping.filter(hasNewTests);
  const shortLocal = localOnly(facts);
  const noSonar = localWithoutSonar(facts);
  const demo = facts.demo;
  const rows = demo ? demo.approvals?.flatMap(({ preview, titles }) => (titles.length ? titles : ['Test title not recorded']).map((title) =>
    `<tr><td>${prose(title)}</td><td>${inlineCode(preview)}</td></tr>`)) ?? [] : shipped.flatMap((item) => {
    const { tests, addedTests } = item.detail ?? {};
    const titles = tests?.map(({ title }) => title) ?? [];
    if (addedTests == null || titles.length < addedTests) titles.push(undefined);
    return titles.map((title) => `<tr><td>${inlineCode(nameOf(item))}<br>${title ? prose(title) : 'Test title not recorded'}</td><td>${item.pr.number === null ? prLink(item, shortLocal ? 'Local PR' : undefined) : `<span class="numbered-pr">${prLink(item)}</span>`}${noSonar || item.gate === 'passed' ? '' : `<br>SonarQube ${e(gateLabel(item.gate))}`}</td></tr>`);
  });
  if (!rows.length) return '';
  const size = Math.ceil(rows.length / Math.min(3, Math.ceil(rows.length / 4)));
  const tables = [];
  for (let i = 0; i < rows.length; i += size) {
    tables.push(`<table aria-label="New tests, part ${String(tables.length + 1)}"><thead><tr><th scope="col">${demo ? 'Approved test' : 'Function and test'}</th><th scope="col">${demo ? 'Preview' : 'PR'}</th></tr></thead><tbody>${rows.slice(i, i + size).join('\n')}</tbody></table>`);
  }
  const checked = shortLocal ? shipped.filter(({ gate }) => gate !== 'not-run') : shipped;
  const gate = demo ? '' : noSonar ? '<p>SonarQube was not run: these PRs stayed on this computer.</p>'
    : `<p>${String(checked.filter(({ gate }) => gate === 'passed').length)} of ${String(checked.length)} passed SonarQube.</p>`;
  return `<section id="new-tests"><h2>The new tests</h2>${gate}<div class="test-tables">${tables.join('\n')}</div></section>`;
}

function aboutDemo(demo: NonNullable<Facts['demo']>) {
  const byDate = new Map<string, Map<string, number>>();
  for (const label of demo.replies) {
    const match = /^(?:writer: |reviewer: )?recorded reply from (.+) on (\d{4}-\d{2}-\d{2})$/.exec(label);
    const model = match?.[1];
    const date = match?.[2];
    if (!model || !date || !Number.isFinite(Date.parse(date))) continue;
    const models = byDate.get(date) ?? new Map<string, number>();
    models.set(model, (models.get(model) ?? 0) + 1);
    byDate.set(date, models);
  }
  const dateLabel = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const conjunction = new Intl.ListFormat('en-GB');
  const replies = [...byDate].map(([date, models]) => `${conjunction.format([...models].map(([model, count], index) =>
    `${index === 0 ? counted(count, 'reply', 'replies') : String(count)} from ${model}`))}, on ${dateLabel.format(Date.parse(date))}`);
  const previews = demo.previews.map((preview) => inlineCode(preview.split('; patch saved at ').at(-1) ?? preview));
  return `<section><h2>About the demo</h2><p>Recorded: the scan results${replies.length ? `, ${e(replies.join('; '))}` : ''}. Live: the test checks, the restart, the proof ledger and this report.</p>${previews.length ? `<ul>${list(previews)}</ul>` : ''}</section>`;
}

export type NewspaperEdition = { original: string; laidOutOn: number };
export const isHtmlFilename = (name: string) => /^.+\.html$/u.test(name) && !/[<>:"/\\|?*\p{Cc}\p{Surrogate}]/u.test(name);

export function renderPage(input: Facts, edition?: NewspaperEdition, rejectionTimes: readonly RejectionTime[] = []): string {
  const facts = { ...input, timeZone: input.timeZone ?? ist };
  const clock = clockFor(facts);
  const display = displayIn(clock);
  const night = isNightShift(facts);
  const zone = facts.timeZone === ist || facts.timeZone === 'Asia/Calcutta' ? 'IST' : facts.timeZone;
  const { target, shift, ledger, nightLogName } = facts;
  const totals = survivorTotals(facts);
  const action = needs(facts, display);
  const bugs = possibleBugs(facts);
  const wrong = whatWentWrong(facts, display, bugs.checkNote);
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: facts.timeZone });
  const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: facts.timeZone });
  const dateline = Number.isFinite(facts.finished) ? `${weekday.format(facts.finished)}, ${date.format(facts.finished)}` : shift.date;
  const reprint = edition && isHtmlFilename(edition.original) ? `<p>This edition was laid out again on ${date.format(edition.laidOutOn)} from the night's saved results. The numbers and findings are unchanged. <a href="./${e(encodeURIComponent(edition.original))}">Original report</a></p>` : '';
  const log = logLink(nightLogName, night);
  const deck = standfirst(facts, night);
  const notices = shipmentNotices(facts);
  const masthead = `The Graveyard Shift${facts.demo ? ' — Demo' : ''}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${masthead} — ${e(target)} · ${e(shift.date)}</title>
<style>${css}${facts.demo ? demoCss : ''}</style>
</head>
<body${facts.demo ? ' class="demo"' : ''}><main>
${totals.warning ? `<p>${e(totals.warning)}</p>` : ''}
<header><p class="masthead">${masthead}</p>
<p class="edition"><strong>${night ? 'Night' : 'Day'} Edition · ${e(zone)} · ₹0</strong><time datetime="${e(shift.date)}">${e(dateline)}</time><span>${prose(target)}</span><span>${shiftRange(clock, shift.start, facts.finished)}</span></p></header>
<div class="front"><article class="lead"><h1>${e(frontStory(facts).headline)}</h1>${deck ? `<p class="standfirst">${e(deck)}</p>` : ''}${leadStory(facts, clock, rejectionTimes, notices.promoted[0])}</article>
${action || wrong ? `<div class="desk">${action}${wrong}</div>` : ''}
${figures(facts, totals, night)}
${deaths(facts, night, notices.ordered)}</div>
${bugs.html}
${newTests(facts)}
${facts.demo ? aboutDemo(facts.demo) : ''}
${scorecard(facts, totals.line, night, clock)}
${!facts.demo && !shift.rehearsal && facts.rankingOffReason ? `<p>SonarQube ranking was off: ${display(facts.rankingOffReason)}; survivors were ranked by Git churn and mutation kind.</p>` : ''}
${harmless(facts, display)}
${bugRecords(facts, prose, true)}
<footer>${reprint}${log ? `<p>${log}</p>` : ''}<p>Proof ledger before sealing: ${counted(ledger.count, 'entry', 'entries')}. Latest hash: ${ledger.latestHash ? displayHash(ledger.latestHash) : '<code>none</code>'}.</p>
<p>Verify with <code>npm run verify-ledger</code> using this run's state directory.</p></footer>
</main></body></html>
`;
}
