import { counted } from '../scout/log.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Facts } from './facts.js';
import { accountActions, clockFor, gateLabel, letGo, numberOrUnknown, otherActions, possibleBugs, problems, reportWording, shipmentSentence } from './render.js';
import { minutes, phaseNames, timelineTotals } from './timeline.js';

const css = `
:root{color-scheme:light;--paper:#e7eae4;--ink:#181e1b;--muted:#48544c;--stone:#ced6cc;--grass:#396344;--amber:#f1dfc6}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1.0625rem/1.5 Georgia,'Times New Roman',serif;overflow-wrap:anywhere}
main{max-width:69rem;margin:auto;padding:clamp(1rem,3vw,2.25rem) clamp(1rem,3vw,2rem) 3rem}
h1,h2,h3,p,ul,ol,dl,dd{margin:0}
a{color:inherit;text-underline-offset:.18em}
a:focus-visible{outline:2px solid #a14c07;outline-offset:3px}
.masthead{font-size:clamp(2.5rem,8vw,6rem);font-weight:bold;line-height:.98;letter-spacing:-.045em;text-align:center;padding:.12em 0 .23em;border-bottom:6px double}
.dateline{display:flex;justify-content:space-between;flex-wrap:wrap;gap:.25rem 1.25rem;padding:.45rem 0;border-bottom:1px solid;font-size:.95rem}
.glossary{margin-top:.55rem;color:var(--muted);font-size:.95rem}
.lead,.columns{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:clamp(1.25rem,4vw,3rem)}
.lead{padding:1.75rem 0 2rem;align-items:start}
h1{font-size:clamp(2rem,5.3vw,3.85rem);line-height:1.02;letter-spacing:-.04em;text-wrap:balance}
h2{font-size:clamp(1.5rem,3vw,2.125rem);line-height:1.12;letter-spacing:-.025em}
.lede{font-size:1.22rem;margin-top:.85rem;max-width:34em}
.needs{background:var(--ink);color:var(--paper);padding:1.15rem 1.35rem}
.needs ol,.details{padding-left:1.25rem;margin-top:.4rem}
.needs li,.details li{margin-top:.55rem}
.needs small{display:block;color:#d2dcd3;font-size:.92rem}
.pr-links,.key{display:flex;flex-wrap:wrap;gap:.18rem .85rem;padding:0;list-style:none}
.needs .pr-links li,.key li{margin:0}
.numbers{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-block:1px solid}
.numbers div{min-width:0;padding:.8rem .9rem;border-inline-start:1px solid #a6afa6}
.numbers div:first-child{border-inline-start:0}
.numbers dt{font-size:.91rem;color:var(--muted)}
.numbers dd{font-size:clamp(1.15rem,2.4vw,2rem);line-height:1.13;font-weight:bold;font-variant-numeric:tabular-nums}
section,.columns{margin-top:2.15rem}
.note{margin-top:.42rem;color:var(--muted)}
.graves{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1.15rem;margin-top:1rem}
.grave{display:flex;flex-direction:column;text-align:center;border:1px solid #a7b3a7;border-bottom:6px solid var(--grass);border-radius:46% 46% 0 0 / 3.8rem 3.8rem 0 0;background:var(--stone);padding:2rem 1rem .85rem}
.grave h3{line-height:1.15;font-size:1.35rem}
.died,.verdict{font-size:.92rem;color:var(--muted)}
.inscription{flex:1;font-style:italic;padding:.7rem 0}
.verdict{border-top:1px solid #a2aca2;padding-top:.5rem}
.bar{display:flex;height:2.4rem;margin-top:.85rem;outline:1px solid var(--ink);outline-offset:1px;overflow-x:auto}
.bar span{min-width:1px;flex-basis:0}
.scan{background:#85978b}.write{background:var(--ink)}.ship{background:var(--grass)}
.pause{background:repeating-linear-gradient(135deg,#f5e2c9 0 6px,#b57237 6px 10px)}
.network{background:repeating-linear-gradient(45deg,#f2d7b3 0 3px,#784621 3px 5px)}
.retry{background:#d4aa72}.unknown{background:#b9c0b9}
.times{display:flex;justify-content:space-between;margin-top:.3rem;font-variant-numeric:tabular-nums}
.key{gap:.25rem 1rem;margin-top:.55rem;font-size:.92rem}
.key i{display:inline-block;width:.82em;height:.82em;margin-right:.35em;border:1px solid var(--ink)}
.columns>*{padding:1.15rem;margin:0}
.wrong{background:var(--amber)}
footer{margin-top:2.3rem;padding-top:.8rem;border-top:5px double var(--ink);font-size:.92rem;color:var(--muted)}
footer p+p{margin-top:.32rem}
@media(max-width: 52rem){.lead,.columns{grid-template-columns:minmax(0,1fr)}.graves{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width: 34rem){.graves{grid-template-columns:minmax(0,1fr)}.numbers{grid-template-columns:repeat(2,minmax(0,1fr))}.numbers div:nth-child(odd){border-inline-start:0}.numbers div:nth-child(n+3){border-top:1px solid #a6afa6}}
`;

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const e = (text: string) => text.replace(/[&<>"']/g, (char) => entities[char] ?? char);
const list = (items: string[]) => items.map((item) => `<li>${item}</li>`).join('');

function logLink(name: string | undefined) {
  if (!name || name === '.' || name === '..' || /[\\/:\p{Cc}\p{Surrogate}]/u.test(name)) return 'not recorded';
  return `<a href="./${e(encodeURIComponent(name))}">${e(name)}</a>`;
}
const plural = (n: number, singular: string, pluralForm: string) => n === 1 ? singular : pluralForm;

function link(url: string, label: string, allowFile = false) {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const safe = /^(?:https?:\/\/|file:\/\/\/)/i.test(url) &&
    (parsed?.protocol === 'http:' || parsed?.protocol === 'https:' || (allowFile && parsed?.protocol === 'file:' && !parsed.host));
  return safe ? `<a href="${e(url)}">${e(label)}</a>` : e(label);
}

export function frontStory(facts: Facts) {
  const n = facts.shipping.length;
  const openAccounts = facts.accountIssues.filter(({ end }) => end === null);
  const signedOut = openAccounts.find(({ state }) => state === 'Signed out' || state === 'Sign-in expired');
  const account = signedOut ?? openAccounts[0];
  const killed = facts.counts.killed;
  const hasProblems = problems(facts).length > 0;
  const headline = n ? killed ? `${counted(killed, 'mutant')} buried.` : `${counted(n, 'test PR')} opened.`
    : signedOut ? 'A sign-in problem, and no pull requests.'
      : account ? 'An account needs attention. No pull requests opened.'
        : hasProblems ? 'A rough shift. No pull requests opened.' : 'A quiet shift. No pull requests opened.';
  const shiftMs = facts.finished - facts.shift.start;
  const long = [...facts.pauses.map(({ start, end }) => ({ start, end, phase: 'pause' })), ...facts.waits]
    .map(({ start, end, phase }) => ({ phase, ms: Math.min(end ?? facts.finished, facts.finished) - Math.max(start, facts.shift.start) }))
    .filter(({ ms }) => ms > 0 && ms > shiftMs / 4).sort((a, b) => b.ms - a.ms)[0];
  const slow = long?.phase === 'pause' ? ' A long pause slowed the night.'
    : long?.phase === 'network' ? ' A long network wait slowed the night.'
      : long?.phase === 'retry' ? ' A long wait before retrying slowed the night.' : '';
  const lede = n ? `${counted(n, 'pull request')} ${plural(n, 'is', 'are')} ready for you to look at.`
    : account ? `${account.title}: ${account.action}.`
      : hasProblems ? 'See what interrupted the work below.' : 'There are no test changes to review.';
  return { headline: headline + slow, lede: lede + (long ? ` That stretch took ${minutes(long.ms)}.` : '') };
}

function needs(facts: Facts) {
  const actions = accountActions(facts).map(e);
  const n = facts.shipping.length;
  if (n) {
    const links = facts.shipping.map(({ pr, file }) => link(pr.url, pr.number === null ? fileLabel(file) : `#${String(pr.number)}`, true));
    actions.push(`Review ${counted(n, 'pull request')}. <small>Added lines in total: ${e(numberOrUnknown(facts.counts.addedLines))}.</small>
<ul class="pr-links" aria-label="Pull requests">${list(links)}</ul>`);
  }
  for (const bug of possibleBugs(facts)) actions.push(`Check a possible bug in ${e(bug.function)}.<small>${e(bug.reason)}${bug.known
    ? ` ${link(bug.known.url, 'Already reported upstream')}. ${e(bug.known.note)}` : ''}</small>`);
  actions.push(...otherActions(facts).map(e));
  return `<aside class="needs"><h2>Needs you</h2>${actions.length ? `<ol>${list(actions)}</ol>` : '<p>None recorded.</p>'}</aside>`;
}

function obituaries(facts: Facts) {
  if (!facts.shipping.length) return '<p class="note">No pull requests opened, so there are no obituaries.</p>';
  const wording = reportWording(facts);
  const clock = clockFor(facts);
  const stones = facts.shipping.map(({ file, pr, gate, detail }, index) => {
    const name = detail?.function ?? fileLabel(file);
    const when = detail?.openedAt == null ? 'opening time not recorded' : `died ${clock.format(detail.openedAt)}`;
    const mutants = detail ? counted(detail.mutants, 'mutant') : 'Mutant count not recorded';
    const label = pr.number === null ? 'Local pull request' : `Pull request ${String(pr.number)}`;
    return `<article class="grave"><h3>${e(name)}</h3><p class="died">${e(mutants)}, ${e(when)}</p>
<p class="inscription">${e(shipmentSentence(facts, index, wording))}</p>
<p class="verdict">${link(pr.url, label, true)}<br>SonarQube ${e(gateLabel(gate))}</p></article>`;
  });
  return `<section><h2>Obituaries</h2><p class="note">What the new tests catch, and what still needs checking.</p><div class="graves">${stones.join('\n')}</div></section>`;
}

function timeline(facts: Facts) {
  const spans = (facts.timeline ?? []).filter(({ phase, start, end }) => Object.hasOwn(phaseNames, phase) && Number.isFinite(end - start) && end > start);
  const clock = clockFor(facts);
  const description = spans.map(({ phase, start, end }) => `${phaseNames[phase]} from ${clock.format(start)} to ${clock.format(end)} (${minutes(end - start)})`).join('; ');
  const bar = spans.map(({ phase, start, end }) =>
    `<span class="${e(phase)}" style="flex-grow:${e(String(end - start))}"></span>`).join('');
  const key = timelineTotals(spans).map(({ phase, name, ms }) => `<i aria-hidden="true" class="${e(phase)}"></i>${e(name)}, ${e(minutes(ms))}`);
  return `<section><h2>How the night went</h2>${bar ? `<div class="bar" role="img" aria-label="${e(description)}">${bar}</div>
<div class="times"><span>${clock.format(facts.shift.start)}</span><span>${clock.format(facts.finished)}</span></div>
<ul class="key">${list(key)}</ul>` : '<p class="note">No phase timing was recorded.</p>'}</section>`;
}

export function renderPage(facts: Facts): string {
  const { target, shift, counts, measurement, ledger, nightLogName } = facts;
  const clock = clockFor(facts);
  const { headline, lede } = frontStory(facts);
  const wrong = problems(facts);
  const letGoLabels = { equivalent: 'equivalent', unrealistic: 'unrealistic', 'rejected-by-reviewer': 'rejected by the reviewer', stubborn: 'stubborn' };
  const released = letGo(facts).map(({ verdict, count, reasons }) => `<strong>${String(count)} ${letGoLabels[verdict]}</strong>${reasons.length
    ? `<ul class="details">${list(reasons.map(e))}</ul>` : ''}`);
  const log = logLink(nightLogName);
  const pct = (value: number | null | undefined) => value == null ? 'not measured' : `${String(value)}%`;
  const files = facts.shipping.length ? ` · ${counted(measurement.files.length, 'file')} in comparison` : ' · no tests shipped';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Graveyard Shift — ${e(target)} · ${e(shift.date)}</title>
<style>${css}</style>
</head>
<body><main>
<header>
<p class="masthead">The Graveyard Shift</p>
<div class="dateline"><strong>Morning report for ${e(target)}</strong><time>${e(shift.date)}</time><span>${clock.format(shift.start)}–${clock.format(facts.finished)} local time</span></div>
<p class="glossary">A mutant is a small deliberate bug. A survivor is one your tests didn’t notice.</p>
</header>
<div class="lead"><div><h1>${e(headline)}</h1><p class="lede">${e(lede)}</p></div>${needs(facts)}</div>
<dl class="numbers">
<div><dt>New tests shipped</dt><dd>${e(numberOrUnknown(counts.newTests))}</dd></div>
<div><dt>Mutants killed by shipped tests</dt><dd>${e(numberOrUnknown(counts.killed))}</dd></div>
<div><dt>Mutation score${e(files)}</dt><dd>${e(pct(measurement.before?.percent))} → ${e(pct(measurement.after?.percent))}</dd>${measurement.error ? `<small>${e(measurement.error)}</small>` : ''}</div>
<div><dt>Survivors</dt><dd>${e(numberOrUnknown(counts.neverReached))} never reached</dd><small>${e(numberOrUnknown(counts.unfinished))} unfinished</small></div>
</dl>
${obituaries(facts)}
${timeline(facts)}
<div class="columns">
${wrong.length ? `<section class="wrong"><h2>What went wrong</h2><ul class="details">${list(wrong.map(e))}</ul></section>` : '<p class="note">Nothing went wrong.</p>'}
<section><h2>Let go</h2><ul class="details">${list(released)}</ul></section>
</div>
<footer><p>Proof ledger before this report was sealed: ${e(counted(ledger.count, 'entry', 'entries'))}. Latest hash: <code>${e(ledger.latestHash ?? 'none')}</code>.</p>
<p>Verify the chain with <code>npm run verify-ledger</code> using this run’s state directory. Night log: ${log}.</p></footer>
</main></body></html>
`;
}
