import { humanFix } from '../night/attention.js';
import { timedRoles } from '../night/time.js';
import { counted, oneLine } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Facts } from './facts.js';
import { mutationSentence, mutationSpan } from './notices.js';
import { accountActions, displayHash, escapeHtml as e, gateLabel, numberOrUnknown, otherActions, possibleBugs, problems, shipmentHole, shortReason } from './render.js';

const css = `
:root{font-size:16px;color-scheme:light;--paper:#f3ecdd;--ink:#201b17;--red:#8b1a1a}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.38 Georgia,'Times New Roman',serif;overflow-wrap:anywhere}
main{max-width:74rem;margin:auto;padding:1rem clamp(1rem,3vw,2rem) 2rem}
h1,h2,h3,p,ul,ol,dl,dd{margin:0}
a{color:inherit;text-underline-offset:.16em}
a:focus-visible,summary:focus-visible{outline:2px solid var(--red);outline-offset:3px}
.masthead{text-align:center;font-weight:bold;font-size:clamp(2.4rem,6vw,4.6rem);line-height:1;letter-spacing:-.055em;border-bottom:4px double;padding:.06em 0 .14em}
.edition{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.15rem 1rem;border-bottom:1px solid;padding:.33rem 0;font-size:1rem}
.edition strong{color:var(--red)}
.glossary,.next,.standfirst{margin-top:.5rem;font-size:1rem}
.lead{display:grid;grid-template-columns:minmax(0,4fr) minmax(0,7fr);gap:clamp(1rem,4vw,2.8rem);align-items:start;padding:.8rem 0}
h1{font-size:clamp(2rem,4.4vw,3.6rem);line-height:1;letter-spacing:-.045em;text-wrap:balance}
h2{font-size:1.55rem;line-height:1.12}h3{font-size:1.12rem;line-height:1.18}
.needs{border-top:2px solid var(--red);padding-top:.35rem;min-width:0}
.needs ol,section ul{padding-left:1.2rem;margin-top:.3rem}
.needs li+li,section li+li{margin-top:.22rem}
.needs small{display:block;font-size:1rem}
.needs .pr-links{list-style:none;padding:0;margin:.12rem 0 0;display:flex;flex-wrap:wrap;gap:.06rem .7rem}
.needs .pr-links li{margin:0}
.numbers{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-block:1px solid}
.numbers div{padding:.5rem .6rem;min-width:0}
.numbers div+div{border-inline-start:1px solid}
.numbers dt,code{font-size:.9375rem}.numbers dd{font-size:clamp(1rem,1.8vw,1.5rem);font-weight:bold;line-height:1.15;font-variant-numeric:tabular-nums}
section{margin-top:1rem}section h2{margin-bottom:.35rem}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border-top:1px solid;text-align:left;vertical-align:top;padding:.25rem .55rem .25rem 0}
tbody th{width:37%;font-weight:normal;font-variant-numeric:tabular-nums}
tbody tr:last-child{border-bottom:1px solid}
.notices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,21rem),1fr));gap:.45rem}
.notice{border:2px solid var(--ink);padding:.42rem .58rem;min-width:0}
.notice-source{white-space:pre}
.notice>.notice-source{display:block;border-bottom:1px solid;padding-bottom:.24rem;margin-bottom:.25rem;overflow-x:auto}
.notice h3{font-weight:bold;font-variant:small-caps}
.notice .proof{font-size:1rem;margin-top:.22rem}
summary{cursor:pointer;font-weight:bold;margin-top:.3rem}
footer{border-top:4px double;margin-top:1rem;padding-top:.4rem;font-size:1rem}
@media(max-width: 54rem){.lead{grid-template-columns:minmax(0,1fr);gap:.7rem}}
@media(max-width: 35rem){.numbers{grid-template-columns:repeat(2,minmax(0,1fr))}.numbers div:nth-child(odd){border-inline-start:0}.numbers div:nth-child(n+3){border-top:1px solid}}
`;

const list = (items: string[]) => items.map((item) => `<li>${item}</li>`).join('');
const ist = 'Asia/Kolkata';
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: ist });
const time = (value: number) => clock.format(value);
const range = (start: number, end: number) => `${time(start)}–${time(end)}`;
const inlineCode = (text: string) => `<code>${e(text)}</code>`;
const display = (text: string) => e(text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g,
  (stamp) => Number.isFinite(Date.parse(stamp)) ? time(Date.parse(stamp)) : 'time not recorded'));
const pct = (value: number | null | undefined) => value == null ? 'not measured' : `${String(value)}%`;
const score = ({ shipping, measurement }: Facts) => shipping.length === 0 && measurement.before?.percent != null
  ? `${pct(measurement.before.percent)} · unchanged (nothing shipped)`
  : `${pct(measurement.before?.percent)} → ${pct(measurement.after?.percent)}`;
type Shipment = Facts['shipping'][number];
const closed = ({ pending, survivors }: Shipment) => !pending && survivors.length > 0;
const sentence = (text: string) => /^[\s\S]*?[.!?](?=\s|$)/.exec(oneLine(text))?.[0] ?? oneLine(text);
const period = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;
const lineLocations = (label: string) => label.replace(/\b(\d+):\d+(?:[–-]\d+:\d+)?(?=[:\s)]|$)/g, 'line $1');
const verificationFailure = /^(?:diff|test|regression|mutant|repeat|suite):/;

function logLink(name: string | undefined) {
  if (!name || name === '.' || name === '..' || /[\\/:\p{Cc}\p{Surrogate}]/u.test(name)) return '';
  return `<a href="./${e(encodeURIComponent(name))}">Night log</a>`;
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
const estimate = (lines: number, count: number) => minutes(Math.max(count, Math.round(lines / 10)));

function review(items: Shipment[]) {
  const n = items.length;
  const lines = items.map(({ detail }) => detail?.addedLines ?? null);
  const known = lines.every((count) => count !== null);
  const total = lines.reduce<number>((sum, count) => sum + (count ?? 0), 0);
  const links = items.map((item) => prLink(item, item.pr.number === null ? prText(item) : `#${String(item.pr.number)}`));
  return `Review ${counted(n, 'PR')}: ${known ? `${counted(total, 'line')} total` : 'line count not recorded'}${items.every(closed) ? ', tests only' : ''} — ${estimate(total, n)}${known ? '' : ' minimum'}.<ul class="pr-links" aria-label="Pull requests">${list(links)}</ul>`;
}

function pushAction({ file, head, reason }: { file: string; head: string; reason: string }, local = '') {
  const next = head ? `push <code>${e(head)}</code> or rerun shipping` : 'rerun shipping';
  return `Push failed for ${e(fileLabel(file))}: ${next} — ${minutes(1)}.<small>${display(period(oneLine(reason)))}${local ? ` ${local}` : ''}</small>`;
}

function needs(facts: Facts) {
  const active = facts.accountIssues.filter(({ end }) => end === null);
  const actions = accountActions(facts).map(({ title, action, detail }) => `${e(title)}: ${action.startsWith('run ') ? `run <code>${e(action.slice(4))}</code>` : e(action)} — ${minutes(1)}.<small>${display(detail)}</small>`);
  const attached = new Set(active.flatMap(({ reviews }) => reviews.map(({ key }) => key)));
  const failed = facts.pushFailures ?? [];
  const local = facts.shipping.filter(({ pr }) => pr.number === null);
  const shown = new Set<typeof failed[number]>();
  for (const item of local) {
    const failure = failed.find(({ file, head }) => file === item.file && head === item.head);
    if (failure) shown.add(failure);
    const reason = item.pushError ?? failure?.reason;
    actions.push(reason ? pushAction({ file: item.file, head: item.head, reason }, prLink(item))
      : `Open ${prLink(item)} and ${item.head ? `publish <code>${e(item.head)}</code>` : 'check its branch'} if you want a remote PR — ${minutes(1)}.`);
  }
  for (const failure of failed) if (!shown.has(failure)) actions.push(pushAction(failure));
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
  const prs = facts.shipping.filter(({ pr, pending }) => pr.number !== null && !pending);
  if (prs.length) actions.push(review(prs));
  const waiting = (facts.waitingReviews ?? []).filter(({ key }) => !attached.has(key)).length;
  if (waiting) actions.push(`Review ${counted(waiting, 'waiting proposal')} — ${minutes(waiting)} minimum.`);
  const outcomes = facts.outcomes.map((item) => ({ ...item, label: lineLocations(item.label) }));
  actions.push(...otherActions({ ...facts, outcomes, shipping: [], failedShipments: [] }).map((action) => `${display(shortReason(action))} — ${minutes(1)}.`));
  for (const { function: name, reason, known, suggestion } of possibleBugs(facts)) {
    const action = known ? 'Check the upstream report for' : 'Check a possible bug in';
    actions.push(`${action} ${e(name)} — ${minutes(1)}.<small>${display(period(sentence(reason.split(/^[^\S\r\n\u2028\u2029]*```/m, 1)[0] ?? reason)))}${suggestion ? ` Suggested fix: ${display(period(sentence(suggestion)))}` : ''}${known ? ` ${link(known.url, 'Already reported upstream')}.` : ''}</small>`);
  }
  return actions.length ? `<aside class="needs"><h2>Needs you</h2><ol>${list(actions)}</ol></aside>` : '';
}

function more(items: string[], first: number, cards = false) {
  const format = (rows: string[]) => cards ? `<div class="notices">${rows.join('\n')}</div>` : `<ul>${list(rows)}</ul>`;
  return format(items.slice(0, first)) + (items.length > first
    ? `<details><summary>and ${String(items.length - first)} more</summary>${format(items.slice(first))}</details>` : '');
}

function notices(facts: Facts) {
  const used = new Set<string>();
  const seen = new Set<string>();
  const cards = facts.shipping.flatMap((item) => {
    const hole = shipmentHole(facts, item);
    if (!closed(item) || !hole) return [];
    const identity = JSON.stringify([hole.base ?? item.base, hole.key]);
    if (seen.has(identity)) return [];
    seen.add(identity);
    const name = nameOf(item);
    const sentenceFor = (location = '') => mutationSentence(hole, name, location, e);
    let text = sentenceFor();
    if (used.has(text) && hole.line !== undefined) text = sentenceFor(` at line ${String(hole.line)}`);
    for (let n = used.size + 1; used.has(text); n++) text = sentenceFor(` (notice ${String(n)})`);
    used.add(text);
    const { source, start, end } = mutationSpan(hole);
    const prefix = hole.line === undefined ? '' : `${String(hole.line)} │ `;
    const span = source.slice(start, end).trimEnd();
    const code = `${prefix}${e(source.slice(0, start).trimStart())}${span ? `<u>${e(span)}</u>` : ''}${e(source.slice(end).trimEnd())}`;
    const remembrance = hole.year === undefined ? '' : `This line has been here since ${String(hole.year)}. `;
    const gate = item.gate === 'failed' ? 'failed, see Needs you' : item.gate === 'passed' && item.sha
      ? `passed on ${inlineCode(item.sha.slice(0, 7))}` : e(gateLabel(item.gate));
    return [`<article class="notice"><code class="notice-source" tabindex="0">${code}</code><h3>${e(name)}</h3><p class="mutation">${text}</p>
<p class="proof">${remembrance}${prLink(item)} · SonarQube ${gate}${item.receiptId ? ` · Receipt ${displayHash(item.receiptId)}` : ''}</p></article>`];
  });
  return cards.length ? `<section><h2>Holes closed</h2><p>Until tonight, no test would notice if this line broke.</p>${more(cards, 6, true)}</section>` : '';
}

export function frontStory(facts: Facts) {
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

function harmless(facts: Facts) {
  const seen = new Set<string>();
  const entries = facts.outcomes.flatMap(({ key, verdict, label, reviewerReason, reason }) => {
    if (verdict !== 'equivalent' || seen.has(key)) return [];
    seen.add(key);
    return [`${e(lineLocations(label))}: ${display(period(sentence(reviewerReason || reason)))}`];
  });
  return entries.length ? `<section><h2>Harmless (the change makes no difference)</h2>${more(entries, 5)}</section>` : '';
}

function overruled(facts: Facts) {
  return facts.outcomes.flatMap(({ verdict, label, reason, reviewerReason, reviewRejections, rejections }) => {
    const recorded = rejections.flatMap((text) => /^Attempt \d+: Reviewer rejected: (.+)$/s.exec(text)?.[1] ?? []);
    const reasons = reviewRejections ?? (recorded.length ? recorded : verdict === 'rejected-by-reviewer' ? [reviewerReason || reason] : []);
    return reasons.map((text) => `${lineLocations(label)}: ${period(shortReason(text))}`);
  });
}

function wicketsFor(facts: Facts) {
  const shipped = new Set(facts.shipping.filter(closed).flatMap(({ survivors }) => survivors));
  const unfinished = new Set(facts.leftUnfinished.map(({ key }) => key));
  const missed = new Set(facts.outcomes.filter(({ verdict }) => verdict === 'stubborn').map(({ key }) => key));
  for (const item of [...facts.shipping, ...facts.failedShipments]) {
    for (const { key, reason } of item.dropped) {
      if (verificationFailure.test(reason)) {
        // Shipping drops are keyed by the survivor plus the proposal's prompt hash.
        missed.add(key.split(':').slice(0, 7).join(':'));
      }
    }
  }
  return [...missed].filter((key) => !shipped.has(key) && !unfinished.has(key)).length;
}

const hourMs = 3_600_000;
function interruptions(facts: Facts) {
  return [...facts.pauses.filter(({ failures }) => !failures.length || !failures.every(({ reason }) => humanFix(reason)))
    .map(({ start, end, failures }) => ({ start, end: end ?? facts.finished, role: failures[0]?.role, cause: 'provider unavailable' })),
  ...facts.waits.filter(({ phase }) => phase === 'network').map(({ start, end }) => ({ start, end, role: undefined, cause: 'network unavailable' }))]
    .map((pause) => ({ ...pause, start: Math.max(facts.shift.start, pause.start), end: Math.min(facts.finished, pause.end) }))
    .filter(({ start, end }) => end > start).sort((a, b) => a.start - b.start);
}

export function standfirst(facts: Facts) {
  if (facts.accountIssues.some(({ state, end, reviews, writer }) => end === null &&
    (state === 'Signed out' || state === 'Sign-in expired') && (reviews.length > 0 || writer))) {
    return 'The crew waited at the gate all night. You have the key.';
  }
  const longest = Math.max(0, ...interruptions(facts).map(({ start, end }) => end - start));
  if (longest >= 2 * hourMs && facts.counts.killed > 0) {
    return `Rain stopped play for ${counted(Math.floor(longest / hourMs), 'hour')}. The crew still buried ${String(facts.counts.killed)}.`;
  }
  if (!facts.shipping.some(closed)) return '';
  const wickets = wicketsFor(facts);
  if (wickets === 0 && overruled(facts).length === 0) return 'Not one got away.';
  return wickets >= 10 ? 'A hard night at the crease.' : '';
}

function playerOfTheMatch(shipping: Shipment[]) {
  const deliveries = shipping.map((item) => ({ item,
    tests: item.detail?.tests ?? (item.detail?.addedTests === 1 ? [{ survivors: item.survivors }] : []),
    time: item.detail?.shippedAt ?? item.detail?.openedAt ?? item.pr.openedAt ?? Infinity }));
  const player = deliveries.flatMap(({ item, tests, time }) =>
    tests.map(({ survivors }) => ({ item, count: new Set(survivors).size, time })))
    .sort((a, b) => b.count - a.count || a.time - b.time)[0];
  if (!player || deliveries.some(({ item, tests, time }) => {
    const possible = new Set(item.survivors).size;
    return tests.length !== item.detail?.addedTests && (possible > player.count || (possible === player.count && time <= player.time));
  })) return;
  return player;
}

function scorecard(facts: Facts) {
  const markupRow = (label: string, html: string) => `<tr><th scope="row">${e(label)}</th><td>${html}</td></tr>`;
  const row = (label: string, plain: string) => markupRow(label, e(plain));
  const hours = ((facts.finished - facts.shift.start) / hourMs).toFixed(1);
  const { killed } = facts.counts;
  const wickets = wicketsFor(facts);
  const overrules = overruled(facts).length;
  const rows = [row(`Crew ${String(killed)}${wickets >= 10 ? ' all out' : `/${String(wickets)}`} in ${hours} hours`,
    `${counted(killed, 'mutant')} killed by shipped tests; ${counted(wickets, 'survivor')} tried but not killed.`)];
  if (overrules) rows.push(row(`Third umpire overruled ${String(overrules)}`, `The reviewer rejected ${counted(overrules, 'test')}.`));
  const shipped = facts.shipping.filter(closed);
  const player = playerOfTheMatch(shipped);
  if (shipped.length) rows.push(markupRow('Player of the match', player
    ? `${e(counted(player.count, 'mutant'))} killed by one test in ${e(nameOf(player.item))}, ${prLink(player.item)}.`
    : 'Not recorded: the shipment did not identify which tests killed the mutants.'));
  if (facts.leftUnfinished.length) rows.push(row('Not out', `${counted(facts.leftUnfinished.length, 'survivor')} started but unfinished.`));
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
    const breaks = short.map(({ start, end }) => end - start < 60_000 ? `${time(start)}, under a minute` : range(start, end));
    rows.push(row(`Chai breaks: ${String(short.length)} (${breaks.join(', ')})`, 'Short provider or network pauses; the crew carried on.'));
  }
  return `<section><h2>Scorecard of the night</h2><table><thead><tr><th scope="col">On the scorecard</th><th scope="col">What it means</th></tr></thead><tbody>${rows.join('\n')}</tbody></table></section>`;
}

function whatWentWrong(facts: Facts) {
  const pushReasons = [...(facts.pushFailures ?? []).map(({ reason }) => reason), ...facts.shipping.flatMap(({ pushError }) => pushError ? [pushError] : [])];
  const outcomes = facts.outcomes.map((item) => ({ ...item, label: lineLocations(item.label), rejections: item.rejections.filter((reason) =>
    !/^Attempt \d+: Reviewer rejected:/.test(reason) && !verificationFailure.test(reason.replace(/^Attempt \d+: /, ''))) }));
  const leftUnfinished = facts.leftUnfinished.map((item) => ({ ...item, key: item.label ? lineLocations(item.label) : lineLocations(item.key),
    label: item.label ? lineLocations(item.label) : '' }));
  const wrong = problems({ ...facts, outcomes, leftUnfinished, accountIssues: facts.accountIssues.filter(({ end }) => end !== null),
    incidents: facts.incidents.filter((item) => !pushReasons.some((reason) => item.text.includes(reason))),
    pauses: facts.pauses.map((pause) => ({ ...pause, failures: pause.failures.map((failure) => {
      const fix = humanFix(failure.reason);
      return fix && facts.accountIssues.some(({ service, state, start }) => service === fix.service && state === fix.state && start <= pause.start)
        ? { ...failure, reason: 'account access blocked the call' } : failure;
    }) })),
  });
  const measurement = facts.measurement.error;
  if (measurement && !(facts.shipping.length === 0 && measurement === 'No tests shipped; no post-shipment measurement.')) wrong.push(measurement);
  if (!facts.shift.rehearsal && facts.rankingOffReason) {
    wrong.unshift(`SonarQube ranking was off: ${facts.rankingOffReason}; survivors were ranked by Git churn and mutation kind.`);
  }
  const failures = [...new Set(wrong)].map((text) => display(text.replace(/^(\d{2}:\d{2}) — Restarted after/, 'Restarted at $1 after')));
  const decisions = overruled(facts).map(display);
  return failures.length || decisions.length ? `<section><h2>What went wrong</h2>${decisions.length ? more(decisions, 5) : ''}${failures.length ? more(failures, 5) : ''}</section>` : '';
}

function whatsNext(facts: Facts) {
  const remaining = facts.outstanding.length;
  if (!remaining) return '';
  const next = facts.next;
  return `<p class="next"><strong>What's next:</strong> ${counted(remaining, 'survivor')} left.${next ? ` Next night starts with <code>${e(next.file)}</code>, ranked by ${e(next.rankedBy)}.` : ''}</p>`;
}

export function renderPage(input: Facts): string {
  const facts = { ...input, timeZone: ist };
  const { target, shift, counts, ledger, nightLogName } = facts;
  const touched = new Set(facts.shipping.filter(({ pending }) => !pending).map(({ file }) => file));
  const action = needs(facts);
  const log = logLink(nightLogName);
  const deck = standfirst(facts);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Graveyard Shift — ${e(target)} · ${e(shift.date)}</title>
<style>${css}</style>
</head>
<body><main>
<header><p class="masthead">The Graveyard Shift</p>
<p class="edition"><strong>Night Edition · IST · ₹0</strong><span>${e(target)} · <time>${e(shift.date)}</time> · ${range(shift.start, facts.finished)}</span></p>
<p class="glossary">A mutant is a small deliberate bug. A survivor is one your tests didn't notice.</p></header>
<div class="lead"><div><h1>${e(frontStory(facts).headline)}</h1>${deck ? `<p class="standfirst">${e(deck)}</p>` : ''}</div>${action}</div>
<dl class="numbers">
<div><dt>Tests shipped</dt><dd>${e(numberOrUnknown(counts.newTests))}</dd></div>
<div><dt>Mutants killed</dt><dd>${e(numberOrUnknown(counts.killed))}</dd></div>
<div><dt>Mutation score · ${counted(touched.size, 'file')} touched</dt><dd>${e(score(facts))}</dd></div>
<div><dt>Never reached</dt><dd>${e(numberOrUnknown(counts.neverReached))}</dd></div>
</dl>
${whatsNext(facts)}
${scorecard(facts)}
${notices(facts)}
${harmless(facts)}
${whatWentWrong(facts)}
<footer>${log ? `<p>${log}</p>` : ''}<p>Proof ledger before sealing: ${counted(ledger.count, 'entry', 'entries')}. Latest hash: ${ledger.latestHash ? displayHash(ledger.latestHash) : '<code>none</code>'}.</p>
<p>Verify with <code>npm run verify-ledger</code> using this run's state directory.</p></footer>
</main></body></html>
`;
}
