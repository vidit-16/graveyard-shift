import { redactLocalPaths } from '../local-paths.js';
import { redactSignInFile } from '../tirion.js';
import { humanFix } from '../night/attention.js';
import { settledDetail } from '../night/settled.js';
import { counted, oneLine, previewedPRs } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Facts } from './facts.js';
import type { Score } from './measure.js';
import { mutationSentence } from './notices.js';
import { minutes, timelineTotals } from './timeline.js';
import type { Gate } from '../shipper/index.js';

export function shipmentHole(facts: Facts, shipment: Facts['shipping'][number]) {
  return facts.holes.find(({ key, base }) => (base === undefined || base === shipment.base) && shipment.survivors.includes(key));
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => redactLocalPaths(redactSignInFile(text)).replace(/[&<>"']/g, (char) => entities[char] ?? char);
export const displayHash = (value: string) => `<code title="${escapeHtml(value)}">${escapeHtml(value.slice(0, 12))}</code>`;

const list = (values: string[]) => values.length ? values.map((item) => `- ${oneLine(item)}`).join('\n') : 'None recorded.';
export const percent = (value: Score | null) => value?.percent === null || value?.percent === undefined ? 'not measured'
  : `${String(value.percent)}% (${String(value.detected)}/${String(value.total)})`;

export const clockFor = ({ timeZone }: Facts) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
export const gateLabel = (gate: Gate) => gate.replaceAll('-', ' ');
export const numberOrUnknown = (count: number | null | undefined) => count == null ? 'not recorded' : String(count);

export function closedPRLine(count: number | undefined) {
  return count ? `${counted(count, 'survivor')} left alone because you closed ${count === 1 ? 'its pull request' : 'their pull requests'}.` : '';
}

export function settledEarlierLine({ settledEarlier, settledEarlierByVerdict }: Facts['counts']) {
  return settledEarlier === undefined ? ''
    : `${counted(settledEarlier, 'survivor')} skipped because the earlier night had already settled ${settledEarlier === 1 ? 'it' : 'them'}${settledDetail(settledEarlierByVerdict ?? {})}.`;
}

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
  const diagnostic = (reason: string) => reason.replace(/·\s*sign in with `?claude auth login`?\.?$/i, '').trimEnd().replace(/\.$/, '');
  const reasons = first ? `the ${first.role} could not run: ${diagnostic(first.reason)}` : 'the provider was unavailable';
  const next = different ? `; ${different.role === first?.role ? '' : `the ${different.role} could not run: `}${diagnostic(different.reason)}` : '';
  return `${range}${elapsed}: ${reasons}${next} (${counted(failures.length, 'try', 'tries')}).`;
}

function shipmentSentence(facts: Facts, index: number): string {
  const shipment = facts.shipping[index];
  if (!shipment) return '';
  const { file, survivors, pending, detail } = shipment;
  const name = detail?.function ?? fileLabel(file);
  const evidence = shipmentHole(facts, shipment);
  if (pending) return `The PR for ${name} opened, but its final shipment record is incomplete.`;
  return evidence ? mutationSentence(evidence, name, evidence.line === undefined ? '' : ` at line ${String(evidence.line)}`, escapeHtml)
    : survivors.length ? `The shipped tests were checked against changes in ${name}.` : `No mutant details were recorded for ${name}.`;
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

export function unfinishedAction(facts: Facts) {
  const n = new Set(facts.leftUnfinished.map(({ key }) => key)).size;
  return n ? `${counted(n, 'survivor')} ${n === 1 ? 'was' : 'were'} unfinished when the shift ended; the next shift picks them up.` : '';
}

export function retryPushCommand(remote?: string, sha?: string | null, head = '') {
  const safeRemote = remote && (remote.startsWith('https://github.com/') || remote.startsWith('file:///')) && /^[\w.:/%-]+$/.test(remote);
  return safeRemote && sha && /^[a-f\d]{40}$/i.test(sha) && /^[\w./-]+$/.test(head)
    ? `git push -- ${remote} ${sha}:refs/heads/${head}` : null;
}

export function reviewablePRs({ shipping }: Pick<Facts, 'shipping'>) {
  return shipping.filter(({ pr, pending, gate }) => pr.number !== null && !pending && gate === 'passed');
}

function attention(facts: Facts) {
  const prs = reviewablePRs(facts);
  const lines = prs.reduce((total, { detail }) => total + (detail?.addedLines ?? 0), 0);
  const unknown = prs.filter(({ detail }) => detail?.addedLines == null).length;
  const estimate = (unknown === prs.length ? 0 : Math.max(1, Math.round(lines / 10))) + unknown;
  const pushes = new Map((facts.pushFailures ?? []).map((item) => [JSON.stringify([item.file, item.head]), item]));
  for (const { file, head, sha, pushError } of facts.shipping) {
    if (!pushError) continue;
    const key = JSON.stringify([file, head]);
    const commit = pushes.get(key)?.sha ?? sha;
    pushes.set(key, { file, head, ...(commit ? { sha: commit } : {}), reason: pushError });
  }
  const actions = [
    ...accountActions(facts).map(({ title, action, detail }) => `${title}: ${action.startsWith('run ') ? `run \`${action.slice(4)}\`` : action} — about 1 minute. ${detail}`),
    ...[...pushes.values()].map(({ file, head, sha, reason }) => {
      const command = retryPushCommand(facts.pushRemote, sha, head);
      return `Push failed for ${fileLabel(file)}: ${command ? `run \`${command}\`` : 'the saved report cannot reconstruct the push command'}. ${reason}`;
    }),
    ...otherActions({ ...facts, outcomes: [] }),
    ...(prs.length ? [`Review ${counted(prs.length, 'PR')}; ${unknown ? 'line count not recorded' : `${counted(lines, 'line')} total`} — about ${counted(estimate, 'minute')}. ${prs.map(({ pr }) => pr.url).join(', ')}`] : []),
    ...otherActions({ ...facts, shipping: [], failedShipments: [], outcomes: facts.outcomes.filter(({ key }) => !facts.leftUnfinished.some((item) => item.key === key)) }),
    unfinishedAction(facts),
  ];
  const bugs = bugAttention(facts);
  return [actions.some(Boolean) ? list(actions.filter(Boolean)) : '', bugs ? `<ul>${bugs}</ul>` : ''].filter(Boolean).join('\n\n') || 'None recorded.';
}

function unclosed(facts: Facts) {
  const remaining = ['equivalent', 'unrealistic', 'stubborn', 'rejected-by-reviewer', 'unreviewed', 'disputed'];
  const summaries = remaining.flatMap((kind) => {
    const items = facts.outcomes.filter(({ verdict }) => verdict === kind);
    const count = `${String(items.length)} ${kind}`;
    if (kind === 'equivalent' || kind === 'unrealistic') {
      return [count, ...items.map(({ label, reason, reviewerReason }) => {
        const notes = [...new Set([reason, reviewerReason].filter(Boolean).map((text) => oneLine(text ?? '')))];
        return `${label}: ${notes.join(' — ') || 'No reason recorded.'}`;
      })];
    }
    const example = items[0];
    return example ? [`${count}; example: ${example.label} — ${example.reason}`]
      : kind === 'stubborn' || kind === 'rejected-by-reviewer' ? [count] : [];
  });
  const shipped = new Set(facts.shipping.flatMap(({ survivors }) => survivors));
  return list([...summaries,
    ...facts.outcomes.flatMap(({ label, rejections }) => rejections.filter((reason) => verificationFailure.test(reason.replace(attemptPrefix, '')))
      .map((reason) => `${label}: ${explainSurvived(reason)}`)),
    ...(facts.outstanding.length ? [`${counted(facts.outstanding.length, 'survivor')} ${facts.outstanding.length === 1 ? 'was' : 'were'} not judged; review the unfinished candidates and recorded phase failures in the JSON report.`] : []),
    ...facts.outcomes.filter(({ key, verdict }) => (verdict === 'approved' || verdict === 'covered') && !shipped.has(key))
      .map(({ label }) => `${label}: approved coverage was not confirmed in a shipment.`),
    ...[...facts.shipping, ...facts.failedShipments].flatMap(({ dropped }) => dropped.map(({ key, reason }) => `${key}: ${reason}`)),
  ]);
}

export const receiptAnchor = (id: string) => /^[0-9a-f]{64}-\d+$/.test(id) ? `receipt-${id}` : '';
const sentence = (text: string) => escapeHtml(/[.!?…]$/.test(text) ? text : `${text}.`);
const htmlList = (items: string[]) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;
const collapsed = (title: string, items: string[]) => items.length
  ? `<details><summary>${title}</summary>${htmlList(items)}</details>` : '';

function receiptLink(outcome: Facts['outcomes'][number]) {
  const receipt = outcome.receipts?.find(({ id }) => id === outcome.receiptId);
  const anchor = receipt && receiptAnchor(receipt.id);
  return anchor ? ` <a href="#${anchor}">Run receipt</a>.` : '';
}

export function hasBugProof(outcome: Facts['outcomes'][number]) {
  return Boolean(outcome.receipts?.some(({ id, result, exitCode, command, output }) =>
    id === outcome.receiptId && receiptAnchor(id) && result === 'reproduced' && exitCode === 1 && command.trim() && output.trim()));
}

// The archived afternoon claims predate separate fields for the trigger and promised behavior.
export const legacyBugSummaries = new Map([
  ['src/formatDistanceStrict/index.ts:144:9:144:23:EqualityOperator:3a0ffd38d888', ['The first date is later, and the two time zones count a different number of days between the dates.', 'Use the first date’s time zone as the reference.']],
  ['src/addBusinessDays/index.ts:54:7:54:20:ConditionalExpression:fcbcf165908d', ['The date is a special date type and the number of days is invalid.', 'Keep the input’s date type even when the result is an invalid date.']],
  ['src/eachDayOfInterval/index.ts:75:18:75:31:EqualityOperator:33691606361a', ['Clocks roll back across midnight and the interval ends in the repeated hour.', 'List days only through the day on which the interval ends.']],
  ['src/eachHourOfInterval/index.ts:72:18:72:31:EqualityOperator:33691606361a', ['The interval starts and ends at the same instant in a repeated hour.', 'Include the start of the hour that contains the interval.']],
  ['src/eachMinuteOfInterval/index.ts:77:18:77:31:EqualityOperator:33691606361a', ['A backwards interval spans both occurrences of the same clock time.', 'List every minute from the start back to the end.']],
]);

export function bugsNeedingAttention({ outcomes }: Pick<Facts, 'outcomes'>) {
  return outcomes.flatMap((outcome, index) =>
    outcome.verdict === 'bug' || outcome.verdict === 'needs-maintainer' || outcome.verdict === 'possible-bug' ? [{ outcome, index }] : []);
}

export function bugAttention(facts: Facts) {
  const rows = bugsNeedingAttention(facts).map(({ outcome, index }) => {
    const { key, verdict, label, reason, promise, when } = outcome;
    const older = verdict === 'possible-bug';
    const confirmed = verdict === 'bug' && hasBugProof(outcome);
    const status = older ? 'not settled (older run)' : confirmed ? 'Bug' : 'Needs a maintainer';
    const [legacyWhen, legacyPromise] = older ? legacyBugSummaries.get(key) ?? [] : [];
    const name = escapeHtml(key.startsWith('src/') ? fileLabel(key.split(':')[0] ?? '') : label);
    const receipt = receiptLink(outcome) || (older ? ` <a href="#older-claim-${String(index)}">Archived claim</a> (no run receipt).` : ' No run receipt recorded.');
    return `<strong>${name}</strong> — ${status}. When: ${sentence(oneLine(when ?? legacyWhen ?? 'Not recorded separately'))} ` +
      `Promise: ${sentence(oneLine(promise ?? legacyPromise ?? 'Not established'))}${receipt}` +
      (verdict === 'needs-maintainer' ? ` ${sentence(oneLine(reason))}` : '');
  });
  const visible = 2;
  const more = rows.length - visible;
  return rows.length ? `<li>Check ${counted(rows.length, 'bug')} — about ${counted(rows.length * 10, 'minute')}.` +
    `${htmlList(rows.slice(0, visible))}${collapsed(more > 0 ? `and ${counted(more, 'more bug')}` : '', rows.slice(visible))}</li>` : '';
}

export function bugRecords(facts: Facts, prose = escapeHtml, knownOnFront = false) {
  const text = (value: string) => prose(/[.!?…]$/.test(value) ? value : `${value}.`);
  const settled: string[] = [];
  const other: string[] = [];
  const receipts = new Map<string, string>();
  for (const [index, outcome] of facts.outcomes.entries()) {
    const { verdict, label, upstream, reason } = outcome;
    const name = prose(label);
    if (!knownOnFront && verdict === 'known-upstream' && upstream && /^https?:\/\//i.test(upstream) && hasBugProof(outcome)) {
      settled.push(`${name} — <a href="${escapeHtml(upstream)}">Known bug, reported upstream</a>: ${text(reason)}${receiptLink(outcome)}`);
    } else if (verdict === 'not-a-bug') settled.push(`${name} — Not a bug: ${text(reason)}${receiptLink(outcome)}`);
    else if (verdict === 'possible-bug') other.push(`<span id="older-claim-${String(index)}">${name} — not settled (older run): ${prose(oneLine(reason))}</span>`);
    else if (knownOnFront && verdict === 'needs-maintainer') other.push(`${name} — Needs a maintainer: ${text(reason)}${receiptLink(outcome)}`);
    else if (verdict === 'not-reproduced') other.push(`${name} — not reproduced: the assertion passed on current code.${receiptLink(outcome)}`);
    for (const receipt of outcome.receipts ?? []) {
      const anchor = receiptAnchor(receipt.id);
      if (!anchor) continue;
      receipts.set(anchor, `<details id="${anchor}"><summary>${name} · Run receipt ${escapeHtml(knownOnFront ? receipt.id.slice(0, 12) : receipt.id)}</summary>` +
        (knownOnFront ? `<p>Receipt ID: <code>${escapeHtml(receipt.id)}</code></p>` : '') + `<p><code>${escapeHtml(receipt.command)}</code> · Exit ${receipt.exitCode === null ? 'not available' : String(receipt.exitCode)}` +
        `${receipt.upstreamStatus ? ` · ${escapeHtml(receipt.upstreamStatus === 'checked' ? 'upstream checked' : receipt.upstreamStatus)}` : ''}</p>` +
        `<pre>${escapeHtml(receipt.output)}</pre></details>`);
    }
  }
  // Keep each receipt outside the toggle so a fragment can reveal it even when the list is closed.
  const runs = knownOnFront && receipts.size ? [`<section><h2>Run receipts</h2><details class="receipt-index"><summary aria-controls="receipt-list">${counted(receipts.size, 'run receipt')}</summary></details><div id="receipt-list">${[...receipts.values()].join('\n')}</div></section>`] : [...receipts.values()];
  return [collapsed('Known upstream and not bugs', settled), collapsed('Other bug claims', other), ...runs].filter(Boolean).join('\n');
}

const reviewerRejection = 'Reviewer rejected:';
const attemptPrefix = /^Attempt \d+: /;
export const verificationFailure = /^(?:diff|test|regression|mutant|repeat|suite):/;

export function reviewDecisions(facts: Facts) {
  return facts.outcomes.flatMap(({ verdict, label, reason, reviewerReason, reviewRejections, rejections }) => {
    const recorded = rejections.flatMap((text) => {
      const detail = text.replace(attemptPrefix, '');
      return detail.startsWith(reviewerRejection) ? [detail.slice(reviewerRejection.length).trim()] : [];
    });
    // Attempt records include rejected claims; older summaries only list rejected tests.
    const reasons = recorded.length ? recorded : reviewRejections ?? (verdict === 'rejected-by-reviewer' ? [reviewerReason || reason] : []);
    return reasons.map((text) => ({ label, reason: oneLine(text) }));
  });
}

export const reviewRejectionSummary = (count: number) =>
  `${counted(count, 'reviewer rejection')} across proposal attempts (tests or claims)`;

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
  const slow = long?.phase === 'pause' ? ' A long pause slowed the shift.'
    : long?.phase === 'network' ? ' A long network wait slowed the shift.'
      : long?.phase === 'retry' ? ' A long wait before retrying slowed the shift.' : '';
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

function explainSurvived(reason: string) {
  const prefix = 'Exact mutant at ';
  const suffix = ' was Survived.';
  return reason.split(/([\r\n])/).map((line) => {
    const parts: string[] = [];
    let copied = 0;
    for (let start = line.indexOf(prefix); start !== -1; start = line.indexOf(prefix, copied)) {
      const end = line.indexOf(suffix, start + prefix.length + 1);
      if (end === -1) break;
      parts.push(line.slice(copied, start), 'The new test passed but did not catch the change.');
      copied = end + suffix.length;
    }
    return parts.length ? parts.join('') + line.slice(copied) : line;
  }).join('');
}

export function problems(facts: Facts) {
  const clock = clockFor(facts);
  const at = (time: number | undefined) => Number.isFinite(time) ? `${clock.format(time)} — ` : '';
  const incidents = facts.incidents.map((incident) => typeof incident === 'string' ? { time: 0, text: incident } : incident)
    .filter(({ text }) => text !== 'Rehearsal — not an official run.' && text !== 'network restored');
  const shippingFailures = [
    ...(facts.pushFailures ?? []).map(({ file, reason }) => [file, reason] as const),
    ...facts.failedShipments.map(({ file, error }) => [file, error] as const),
    ...facts.shipping.flatMap(({ file, gate, gateReason, pushError, error }) => [
      [file, pushError], [file, error ?? (gate === 'failed' ? gateReason ?? 'SonarQube quality gate failed.' : null)],
    ] as const),
  ];
  return [
    ...facts.accountIssues.map((issue) => ({ time: issue.start, text: `${accountStatus(issue, clock)}.` })),
    ...facts.pauses.map((pause) => ({ time: pause.start, text: pauseSummary(pause, clock) })),
    ...facts.waits.map(({ start, end, lengthMs, reason }) => ({ time: start, text: `${clock.format(start)} to ${clock.format(end)} (${duration(lengthMs)}): ${reason}` })),
    // A plain deadline is normal; deadline reasons that also report an outage or permission stop are not.
    ...facts.leftUnfinished.filter(({ reason }) => !/^(?:night deadline reached|the deadline arrived before verification finished)\.?$/i.test(reason))
      .map(({ key, label, reason, time }) => ({ time: Date.parse(time ?? ''),
        text: `${at(Date.parse(time ?? ''))}${label && label !== key ? `${label} (${key})` : key}: unfinished: ${reason}` })),
    ...incidents.map(({ time, text }) => ({ time, text: `${time ? at(time) : ''}${text}` })),
    ...shippingFailures.flatMap(([file, reason]) => reason && !incidents.some(({ text }) => text.includes(reason))
      ? [{ time: 0, text: `${fileLabel(file)}: ${reason}` }] : []),
    ...facts.outcomes.flatMap(({ label, time, rejections }) => rejections
      .filter((reason) => {
        const detail = reason.replace(attemptPrefix, '');
        return !detail.startsWith(reviewerRejection) && !verificationFailure.test(detail);
      })
      .map((reason) => ({ time, text: `${at(time)}${label}: ${explainSurvived(reason)}` }))),
  ].sort((a, b) => (a.time || Infinity) - (b.time || Infinity)).map(({ text }) => text);
}

const tokenNumber = new Intl.NumberFormat('en-US');

function tokenCounts({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, ...other }: Record<string, number>) {
  const format = (count: number, label: string) => `${tokenNumber.format(count)} ${label}`;
  const counts = [];
  if (input !== undefined) counts.push(format(input, 'input tokens') + (cached === undefined ? '' : ` (${tokenNumber.format(cached)} cached)`));
  else if (cached !== undefined) counts.push(format(cached, 'cached input tokens'));
  if (output !== undefined) counts.push(format(output, 'output tokens'));
  for (const [key, count] of Object.entries(other)) counts.push(format(count, key.replaceAll('_', ' ')));
  return counts.join(', ') || 'no reported token counts';
}

export function renderReport(facts: Facts): string {
  const { counts, measurement, shift, ledger, demo } = facts;
  const accountStory = !demo && !counts.prs && !facts.shipping.length && facts.accountIssues.some(({ end }) => end === null) ? frontStory(facts) : null;
  const headline = demo ? `${previewedPRs(demo.previews.length)}.` :
    accountStory?.headline ?? (counts.prs ? `Opened ${counted(counts.prs, 'test PR')} for ${facts.target}.` : 'No tests were shipped during this shift.');
  const gateCounts = ['passed', 'failed', 'no-verdict', 'not-run'].map((gate) => `${String(facts.shipping.filter((item) => item.gate === gate).length)} ${gate}`);
  const timeline = timelineTotals(facts.timeline ?? []);
  const problemList = problems(facts);
  const decisions = reviewDecisions(facts);
  const reviewDetails = collapsed(escapeHtml(reviewRejectionSummary(decisions.length)),
    decisions.map(({ label, reason }) => `${escapeHtml(label)}: ${sentence(reason)}`));
  return redactLocalPaths(redactSignInFile([`# ${facts.demo ? 'Demo — ' : ''}${headline}`,
    facts.demo ? `Demo — recorded replies, sample library; ${oneLine(facts.demo.scout)}.` : '',
    ...(facts.demo ? [...facts.demo.replies, ...facts.demo.previews].map(escapeHtml) : []), accountStory?.lede ?? '',
    '## Results', facts.analysis, `${demo ? 'Projected mutation score with approved tests' : 'Mutation score'}: ${percent(measurement.before)} → ${percent(measurement.after)}.`,
    `Files scanned for this comparison (${String(measurement.files.length)}): ${measurement.files.join(', ') || 'none'}.`, measurement.error ?? '',
    `${counted(counts.approvedTests, 'test')} approved in ${counted(counts.approvals, 'proposal')}${demo ? '.' : `; ${counted(counts.prs, 'PR')} opened. SonarQube: ${gateCounts.join(', ')}.`}`,
    `${counted(counts.started, 'survivor')} started, ${String(counts.finished)} finished, ${String(counts.unfinished)} left unfinished.`,
    `${counted(counts.judged, 'survivor')} judged in total, including ${String(facts.outcomes.filter(({ verdict }) => verdict === 'covered').length)} covered by a test written for another survivor.`,
    `${counted(counts.coveredByPriorPR, 'survivor')} already covered by an open PR (including merged PRs).`,
    closedPRLine(counts.leftAloneByClosedPR), settledEarlierLine(counts),
    counts.unknownApprovedTestCounts ? `Test counts unavailable for ${String(counts.unknownApprovedTestCounts)} approved proposals.` : '',
    `${demo ? `Mutants killed by approved tests: ${String(demo.killedKeys.length)}` :
      `Shipped new tests: ${numberOrUnknown(counts.newTests)}; mutants killed by shipped tests: ${numberOrUnknown(counts.killed)}`}. Never reached: ${numberOrUnknown(counts.neverReached)}.`,
    reviewDetails, '## Needs you', attention(facts), '## Holes closed', list(facts.shipping.map(({ pr, detail, gate }, index) => {
      const time = detail?.openedAt == null ? 'time not recorded' : clockFor(facts).format(detail.openedAt);
      const counts = detail ? ` ${detail.function}: ${counted(detail.mutants, 'mutant')}, opened ${time}; added tests: ${numberOrUnknown(detail.addedTests)}, added lines: ${numberOrUnknown(detail.addedLines)}.` : '';
      return `${shipmentSentence(facts, index)}${counts} ${pr.url} (SonarQube ${gateLabel(gate)}).`;
    })), '## Bug claims and receipts', bugRecords(facts) || 'None recorded.',
    '## Couldn’t close', unclosed(facts), '## What went wrong', problemList.length ? list(problemList) : 'Nothing went wrong.',
    '## Time and proof', `${shift.date}: ${clockFor(facts).format(shift.start)} to ${clockFor(facts).format(facts.finished)} local time (${duration(facts.finished - shift.start)}).`,
    list(timeline.map(({ name, ms }) => `${name}: ${minutes(ms)}`)),
    list(facts.models.map(({ name, calls, elapsedMs, tokens }) => `${name}: ${counted(calls, 'call')}, ${duration(elapsedMs)}, ${tokenCounts(tokens)}.`)),
    `Ledger before the report receipt: ${String(ledger.count)} entries, hash ${ledger.latestHash ? displayHash(ledger.latestHash) : 'none'}. Run \`npm run verify-ledger\` with this shift’s state directory. The final report receipt seals the hashes of the JSON, Markdown, HTML, and night log${facts.nightLogName ? ` (${facts.nightLogName})` : ''}.`,
  ].filter(Boolean).join('\n\n') + '\n'));
}
