import { counted } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Facts } from './facts.js';
import { accountActions, frontStory as existingStory, gateLabel, numberOrUnknown, otherActions, possibleBugs, problems, reportWording, shipmentHole, shortReason } from './render.js';

export type Variant = 'a' | 'b';

const css = `
:root{color-scheme:light;--paper:#f3ecdd;--ink:#201b17;--red:#8b1a1a}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.38 Georgia,'Times New Roman',serif;overflow-wrap:anywhere}
main{max-width:74rem;margin:auto;padding:1rem clamp(1rem,3vw,2rem) 2rem}
h1,h2,h3,p,ul,ol,dl,dd,blockquote{margin:0}
a{color:inherit;text-underline-offset:.16em}
a:focus-visible,summary:focus-visible{outline:2px solid var(--red);outline-offset:3px}
.masthead{text-align:center;font-weight:bold;font-size:clamp(2.6rem,8.7vw,6.5rem);line-height:.98;letter-spacing:-.055em;border-bottom:4px double;padding:.06em 0 .14em}
.edition{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.15rem 1rem;border-bottom:1px solid;padding:.33rem 0;font-size:.92rem}
.edition strong{color:var(--red)}
.glossary{font-size:.93rem;margin-top:.55rem}
.lead{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,6fr);gap:clamp(1rem,4vw,2.8rem);align-items:start;padding:1rem 0}
h1{font-size:clamp(2.2rem,5.3vw,4.3rem);line-height:1;letter-spacing:-.045em;text-wrap:balance}
h2{font-size:1.55rem;line-height:1.12}h3{font-size:1.12rem;line-height:1.18}
.lede{font-size:1.2rem;margin-top:.6rem;max-width:32em}
.needs{border-top:2px solid var(--red);padding-top:.35rem;min-width:0}
.needs ol,section ul,details ul{padding-left:1.2rem;margin-top:.3rem}
.needs li+li,section li+li{margin-top:.22rem}
.needs small{display:block;font-size:.88rem}
.needs .pr-links,.needs .classifieds{list-style:none;padding:0;margin:.18rem 0 0}
.pr-links{display:flex;flex-wrap:wrap;gap:.06rem .7rem}
.needs .pr-links li{margin:0}
.classifieds{columns:2;column-gap:1rem;font-size:.82rem;line-height:1.22}
.classifieds li{break-inside:avoid}
.numbers{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-block:1px solid}
.numbers div{padding:.5rem .6rem;min-width:0}
.numbers div+div{border-inline-start:1px solid}
.numbers dt,small{font-size:.88rem}.numbers dd{font-size:clamp(1rem,2vw,1.65rem);font-weight:bold;line-height:1.15;font-variant-numeric:tabular-nums}
section{margin-top:1.2rem}section h2{margin-bottom:.35rem}
table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:.95rem}
th,td{border-top:1px solid;text-align:left;vertical-align:top;padding:.25rem .55rem .25rem 0}
tbody th{width:39%;font-weight:normal;font-variant-numeric:tabular-nums}
thead th{font-size:.8rem;letter-spacing:.04em}
tbody tr:last-child{border-bottom:1px solid}
.strip{display:flex;border:1px solid;margin:0;overflow-x:auto}
.strip blockquote{flex:1 0 auto;padding:.12rem .4rem;font-size:.83rem;line-height:1.23;white-space:nowrap}
.strip blockquote+blockquote{border-inline-start:1px solid}.strip time{font-weight:bold}
.notices{columns:2 23rem;column-gap:1rem}
.notice{break-inside:avoid;border:2px solid var(--ink);padding:.42rem .58rem;margin:0 0 .45rem;font-size:.92rem}
.notice-source{font-size:.87rem;white-space:pre}
.notice>.notice-source{display:block;border-bottom:1px solid;padding-bottom:.24rem;margin-bottom:.25rem;overflow-x:auto}
.notice h3{font-weight:bold;font-variant:small-caps}
.notice .proof{font-size:.83rem;margin-top:.22rem}
summary{cursor:pointer;font-weight:bold}
footer{border-top:4px double;margin-top:1.25rem;padding-top:.4rem;font-size:.88rem}
@media(max-width: 54rem){.lead{grid-template-columns:minmax(0,1fr);gap:1rem}}
@media(max-width: 35rem){.numbers{grid-template-columns:repeat(2,minmax(0,1fr))}.numbers div:nth-child(odd){border-inline-start:0}.numbers div:nth-child(n+3){border-top:1px solid}}
`;

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const e = (text: string) => text.replace(/[&<>"']/g, (char) => entities[char] ?? char);
const list = (items: string[]) => items.map((item) => `<li>${item}</li>`).join('');
const ist = 'Asia/Kolkata';
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: ist });
const time = (value: number) => clock.format(value);
const range = (start: number, end: number) => `${time(start)}–${time(end)}`;
const localText = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g,
  (stamp) => Number.isFinite(Date.parse(stamp)) ? time(Date.parse(stamp)) : 'time not recorded');
const display = (text: string) => e(localText(text));
const pct = (value: number | null | undefined) => value == null ? 'not measured' : `${String(value)}%`;
const score = ({ measurement }: Facts) => `${pct(measurement.before?.percent)} → ${pct(measurement.after?.percent)}`;
const closed = ({ pending, survivors }: Facts['shipping'][number]) => !pending && survivors.length > 0;

function logLink(name: string | undefined, label = name) {
  if (!name || name === '.' || name === '..' || /[\\/:\p{Cc}\p{Surrogate}]/u.test(name)) return '';
  return `<a href="./${e(encodeURIComponent(name))}">${e(label ?? name)}</a>`;
}

function link(url: string, label: string, allowFile = false) {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const safe = /^(?:https?:\/\/|file:\/\/\/)/i.test(url) &&
    (parsed?.protocol === 'http:' || parsed?.protocol === 'https:' || (allowFile && parsed?.protocol === 'file:' && !parsed.host));
  return safe ? `<a href="${e(url)}">${e(label)}</a>` : e(label);
}

const prText = ({ pr, file }: Facts['shipping'][number]) => pr.number === null ? `Local PR for ${fileLabel(file)}` : `PR #${String(pr.number)}`;
const prLink = (item: Facts['shipping'][number], label = prText(item)) => link(item.pr.url, label, true);
const logEvidence = (facts: Facts) => logLink(facts.nightLogName, 'Night log');

function classified(item: Facts['shipping'][number]) {
  const terms = [item.pending || item.detail?.addedLines == null ? null : counted(item.detail.addedLines, 'line'),
    closed(item) ? 'tests only' : null].filter(Boolean);
  const gateNote = item.pending ? '' : item.gate === 'failed' ? 'SonarQube objected; see Needs you.'
    : item.gate === 'no-verdict' ? 'SonarQube yet to respond.' : '';
  if (!item.pending && item.gate === 'passed' && item.sha) terms.push('SonarQube-passed');
  return `Alliance invited for ${prLink(item)}: ${terms.length ? e(terms.join(', ')) + (gateNote ? '. ' : ', ') : ''}${gateNote || 'seeks merge-minded maintainer.'}`;
}

function needs(facts: Facts, variant: Variant) {
  const actions = accountActions(facts).map(display);
  const attached = new Set(facts.accountIssues.filter(({ end }) => end === null).flatMap(({ reviews }) => reviews.map(({ key }) => key)));
  const waiting = (facts.waitingReviews ?? []).filter(({ key, kind }) => kind === 'test' && !attached.has(key)).length;
  const n = facts.shipping.length;
  if (n) {
    const links = facts.shipping.map((item) => variant === 'a' ? classified(item) : prLink(item, item.pr.number === null ? prText(item) : `#${String(item.pr.number)}`));
    actions.push(`Review ${counted(n, 'pull request')}.<ul class="${variant === 'a' ? 'classifieds' : 'pr-links'}" aria-label="Pull requests">${list(links)}</ul>`);
  }
  if (waiting) actions.push(`${counted(waiting, 'tested survivor')} ${waiting === 1 ? 'is' : 'are'} waiting for review.`);
  for (const bug of possibleBugs(facts)) {
    const reason = shortReason(bug.reason.split(/^\s*```/m)[0] ?? bug.reason);
    const evidence = bug.known ? link(bug.known.url, 'Already reported upstream') : logEvidence(facts);
    actions.push(`Check a possible bug in ${e(bug.function)}.<small>${display(reason)}${evidence ? ` ${evidence}.` : ''}</small>`);
  }
  for (const item of facts.shipping) {
    if (item.pending || item.error || item.gate === 'failed' || item.gate === 'no-verdict') {
      actions.push(`${prLink(item)}: ${item.pending ? 'shipment record is incomplete' : `SonarQube ${e(gateLabel(item.gate))}`}${item.error ? `; ${display(shortReason(item.error))}` : ''}.`);
    }
  }
  actions.push(...otherActions({ ...facts, shipping: [] }).map((action) => `${display(shortReason(action))} ${logEvidence(facts)}`.trimEnd()));
  return `<aside class="needs"><h2>Needs you</h2>${actions.length ? `<ol>${list(actions)}</ol>` : '<p>Nothing to do.</p>'}</aside>`;
}

function noticeSource({ line, column, endLine, endColumn, original, mutation }: Facts['holes'][number]) {
  const source = original.split(/\r?\n/, 1)[0] ?? '';
  let start = column === undefined ? 0 : column - 1;
  let end = endLine === line && endColumn !== undefined ? endColumn - 1 : source.length;
  if (column === undefined && original === source && !mutation.includes('\n')) {
    // Older reports kept both excerpts but not the mutation coordinates.
    while (start < end && source[start] === mutation[start]) start++;
    let tail = mutation.length;
    while (end > start && tail > start && source[end - 1] === mutation[tail - 1]) { end--; tail--; }
  }
  const prefix = line === undefined ? '' : `${String(line)} │ `;
  const left = source.length - source.trimStart().length;
  const right = source.trimEnd().length;
  const span = source.slice(Math.max(start, left), Math.min(end, right));
  return `${prefix}${e(source.slice(left, Math.min(start, right)))}${span ? `<u>${e(span)}</u>` : ''}${e(source.slice(Math.max(end, left), right))}`;
}

function noticeSentence(text: string | null | undefined) {
  if (!text) return '';
  const words = text.split(/\s+/);
  return display(words.length > 20 ? `${words.slice(0, 20).join(' ').replace(/[,;:]$/, '')}…` : text);
}

function notices(facts: Facts) {
  const wording = reportWording(facts);
  const entries = facts.shipping.flatMap((item, index) => {
    const hole = shipmentHole(facts, item);
    return closed(item) && hole ? [{ item, hole, index }] : [];
  });
  if (!entries.length) return '';
  const parts = ({ item, index, hole }: typeof entries[number]) => {
    const name = e(item.detail?.function ?? fileLabel(item.file));
    const remembrance = hole.year === undefined ? 'Until tonight, no test would notice if this line broke.'
      : `This line has been here since ${String(hole.year)}. Until tonight, no test would notice if it broke.`;
    const sha = item.sha && (item.gate === 'passed' || item.gate === 'failed') ? ` on <code>${e(item.sha.slice(0, 7))}</code>` : '';
    const proof = `${prLink(item)} · SonarQube ${e(gateLabel(item.gate))}${sha}${item.receiptId ? ` · Receipt <code>${e(item.receiptId)}</code>` : ''}`;
    const sentence = noticeSentence(wording?.holes[index]);
    return `<article class="notice"><code class="notice-source" tabindex="0">${noticeSource(hole)}</code><h3>${name}</h3>
<p>${remembrance}${sentence ? ` ${sentence}` : ''}</p><p class="proof">${proof}</p></article>`;
  };
  const first = entries.slice(0, 6).map(parts);
  const more = entries.slice(6).map(parts);
  return `<section><h2>Holes closed</h2><div class="notices">${first.join('\n')}</div>${more.length ? `<details><summary>and ${String(more.length)} more</summary><ul>${list(more)}</ul></details>` : ''}</section>`;
}

function strip(facts: Facts) {
  const frames = facts.logFrames ?? [];
  if (!frames.length) return '';
  return `<div class="strip" tabindex="0">${frames.map((frame) => `<blockquote><time>${time(frame.time)}</time> “${display(frame.text)}”</blockquote>`).join('')}</div>`;
}

const halfHour = 30 * 60_000;

function interruptions(facts: Facts) {
  return [...facts.pauses.map(({ start, end, failures }) => ({ start, end: end ?? facts.finished, provider: true,
    reason: [...new Set(failures.map(({ reason }) => reason.replace(/\s*·\s*sign in with `?claude auth login`?\.?$/i, '')))].join('; ') || 'The provider was unavailable.' })),
  ...facts.waits.map(({ start, end, reason }) => ({ start, end, provider: false, reason }))]
    .filter(({ start, end }) => end > start).sort((a, b) => a.start - b.start);
}

export function frontStory(facts: Facts) {
  const n = facts.shipping.length;
  const killed = facts.counts.killed;
  if (n) {
    const long = interruptions(facts).reduce((max, { start, end }) => Math.max(max, end - start), 0);
    const tail = long >= 60 * 60_000 ? ` after a ${String(Number((long / 3_600_000).toFixed(1)))}-hour interruption` : '';
    return { headline: killed ? `${counted(killed, 'mutant')} buried.` : `${counted(n, 'test PR')} opened.`,
      lede: `${counted(n, 'pull request')} ${n === 1 ? 'is' : 'are'} ready for review${tail}.` };
  }
  const accounts = facts.accountIssues.filter(({ end }) => end === null);
  const story = existingStory({ ...facts, timeZone: ist });
  if (accounts.some(({ state }) => state === 'Signed out' || state === 'Sign-in expired')) {
    return { headline: 'Sign-in needed. No pull requests opened.', lede: story.lede.split(' That stretch took')[0] ?? story.lede };
  }
  if (accounts.length) return { headline: 'An account needs attention. No pull requests opened.', lede: story.lede.split(' That stretch took')[0] ?? story.lede };
  return problems(facts).length || facts.failedShipments.length
    ? { headline: 'A rough shift. No pull requests opened.', lede: 'The crew left no changes to review after the interruptions below.' }
    : { headline: 'A quiet shift. No pull requests opened.', lede: 'There are no test changes to review.' };
}

function scorecard(facts: Facts, variant: Variant) {
  const comic = variant === 'a' ? strip(facts) : '';
  const row = (label: string, plain: string) => `<tr><th scope="row">${e(label)}</th><td>${plain}</td></tr>`;
  const hours = ((facts.finished - facts.shift.start) / 3_600_000).toFixed(1);
  const { killed, judged } = facts.counts;
  const proof = logEvidence(facts);
  const rows = [row(`Crew ${String(killed)}/${String(judged)} in ${hours} hours`,
    `${counted(killed, 'mutant')} killed by shipped tests; ${counted(judged, 'survivor')} judged over the shift. ${proof}`.trimEnd())];
  if (!comic && facts.leftUnfinished.length) rows.push(row('Not out', `Started but unfinished: ${e(facts.leftUnfinished.map(({ label, key }) => label || key).join(', '))}.`));
  const rejections = facts.outcomes.flatMap(({ rejections, label, reviewerReason, verdict }) => {
    const reasons = rejections.flatMap((entry) => /^Attempt \d+: Reviewer rejected: (.+)$/s.exec(entry)?.[1] ?? []);
    if (!reasons.length && verdict === 'rejected-by-reviewer' && reviewerReason) reasons.push(reviewerReason);
    return reasons.map((reason) => `${e(label)}: ${display(shortReason(reason))}`);
  });
  if (rejections.length) {
    const reasons = `<ul>${list(rejections.slice(0, 3))}</ul>${rejections.length > 3 ? `<details><summary>More reasons</summary><ul>${list(rejections.slice(3))}</ul></details>` : ''}`;
    rows.push(row(`Third umpire overruled ${counted(rejections.length, 'time')}`, `The reviewer rejected ${counted(rejections.length, 'proposal')}. ${proof}${reasons}`));
  }
  const measurementNote = facts.measurement.error ? ` ${display(shortReason(facts.measurement.error))}` : '';
  rows.push(comic ? row('From the night log', `${comic}${measurementNote}`)
    : row('Run rate', `Mutation score: ${e(score(facts))}.${measurementNote}`));
  const short = [];
  for (const { start, end, provider, reason } of interruptions(facts)) {
    if (end - start >= halfHour) rows.push(row(`Rain stopped play ${range(start, end)}`, display(reason)));
    else if (provider) short.push(end - start);
  }
  if (short.length) rows.push(row(`Chai breaks: ${String(short.length)}, ${String(Math.round(short.reduce((a, b) => a + b, 0) / 60_000))} min`, 'Short provider pauses under 30 minutes.'));
  return `<section><h2>Scorecard of the night</h2><table><thead><tr><th scope="col">On the scorecard</th><th scope="col">What it means</th></tr></thead><tbody>${rows.join('\n')}</tbody></table></section>`;
}

function whatWentWrong(facts: Facts) {
  const withoutReviewerDuplicates = facts.outcomes.map((item) => ({ ...item, rejections: item.rejections.filter((reason) => !/^Attempt \d+: Reviewer rejected: /.test(reason)) }));
  const wrong = problems({ ...facts, outcomes: withoutReviewerDuplicates }).map((text) => display(text
    .replace(/^(\d{2}:\d{2}) — Restarted after/, 'Restarted at $1 after')));
  const proof = logEvidence(facts);
  return wrong.length ? `<section><h2>What went wrong</h2><ul>${list(wrong.slice(0, 6))}</ul>${wrong.length > 6
    ? `<details><summary>More interruptions and checks</summary><ul>${list(wrong.slice(6))}</ul></details>` : ''}${proof ? `<small>${proof}</small>` : ''}</section>` : '';
}

function suggestedFixes(facts: Facts) {
  const fixes = possibleBugs(facts).flatMap(({ function: name, suggestion, known }) => suggestion
    ? [`${e(name)}: ${display(suggestion)} ${known ? link(known.url, 'Upstream report') : logEvidence(facts)}`.trimEnd()] : []);
  return fixes.length ? `<section><h2>Suggested fixes</h2><ul>${list(fixes)}</ul></section>` : '';
}

export function renderPage(input: Facts, variant: Variant = 'b'): string {
  const facts = { ...input, timeZone: ist };
  const { target, shift, counts, measurement, ledger, nightLogName } = facts;
  const survivors = counts.neverReached === 0 && counts.unfinished === 0 ? 'All reached'
    : `${numberOrUnknown(counts.neverReached)} never reached · ${numberOrUnknown(counts.unfinished)} unfinished`;
  const touched = new Set(facts.shipping.filter(({ pending }) => !pending).map(({ file }) => file));
  const story = frontStory(facts);
  const log = logLink(nightLogName);
  const check = log && counts.newTests !== null && measurement.before?.percent != null && measurement.after?.percent != null && ledger.latestHash;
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
<div class="lead"><div><h1>${e(story.headline)}</h1><p class="lede">${display(story.lede)}</p></div>${needs(facts, variant)}</div>
<dl class="numbers">
<div><dt>Tests shipped</dt><dd>${e(numberOrUnknown(counts.newTests))}</dd></div>
<div><dt>Mutants killed</dt><dd>${e(numberOrUnknown(counts.killed))}</dd></div>
<div><dt>Mutation score · ${counted(touched.size, 'file')} touched</dt><dd>${e(score(facts))}</dd></div>
<div><dt>Survivors</dt><dd>${e(survivors)}</dd></div>
</dl>
${scorecard(facts, variant)}
${notices(facts)}
${whatWentWrong(facts)}
${suggestedFixes(facts)}
<footer>${log ? `<p>Night log: ${log}.</p>` : ''}<p>Proof ledger before sealing: ${counted(ledger.count, 'entry', 'entries')}. Latest hash: <code>${e(ledger.latestHash?.slice(0, 12) ?? 'none')}</code>.</p>
<p>Verify with <code>npm run verify-ledger</code> using this run's state directory.${check ? " Every number on this page comes from the run's records." : ''}</p></footer>
</main></body></html>
`;
}
