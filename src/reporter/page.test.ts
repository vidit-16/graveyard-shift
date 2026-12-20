import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderSavedReport, runReportPage } from './cli.js';
import type { Facts } from './facts.js';
import { frontStory, renderPage, type Variant } from './page.js';
import { renderReport } from './render.js';
import { buildTimeline, timelineTotals } from './timeline.js';

function fixture(name: 'good' | 'bad' | 'rough'): Facts {
  return JSON.parse(readFileSync(new URL(`./test/${name}.json`, import.meta.url), 'utf8')) as Facts;
}

const region = (html: string, start: string, end: string) => html.split(start)[1]?.split(end)[0] ?? '';

function topLevelSections(html: string) {
  let depth = 0;
  let count = 0;
  for (const [, closing, tag] of region(html, '<main>', '</main>').matchAll(/<(\/?)([a-z][\w-]*)(?:\s[^>]*)?>/gi)) {
    if (/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tag ?? '')) continue;
    if (closing) depth--;
    else if (depth++ === 0 && tag === 'section') count++;
  }
  return count;
}

describe('the night edition', () => {
  it.each(['a', 'b'] as const)('keeps variant %s compact with twelve PRs and hides empty sections', (variant) => {
    const facts = fixture('good');
    const html = renderPage(facts, variant);
    const notices = region(html, '<h2>Holes closed</h2>', '</section>');
    expect(notices.split('<details>')[0]?.match(/class="notice"/g)).toHaveLength(6);
    expect(region(notices, '<details><summary>and 6 more</summary>', '</details>').match(/<li>/g)).toHaveLength(6);
    expect(html).toContain('Review 12 pull requests');
    expect(html).toContain('Night Edition · IST · ₹0');
    expect(html).toContain('date-fns · <time>2026-01-01</time> · 00:30–01:30');
    expect(html).toContain("A mutant is a small deliberate bug. A survivor is one your tests didn't notice.");
    expect(html).toContain('60% → 80%');
    expect(html).toContain('12 files touched');
    expect(html).toContain('<dt>Survivors</dt><dd>All reached</dd>');
    expect(notices).toContain('This line has been here since 2019. Until tonight, no test would notice if it broke.');
    expect(notices).toContain('Until tonight, no test would notice if this line broke.');
    expect(notices).toContain('32 │ if ((<u>years + year</u>) !== 0) {');
    expect(notices).toContain('75 │ while (day <u>&lt;=</u> end) {');
    expect(notices).toContain('51 │ if (diff === 0) return <u>0</u>;');
    expect(notices).toContain('62 │ return <u>constructFrom(options?.in || date, NaN)</u>;');
    expect(html).toContain('.notice{break-inside:avoid;border:2px solid var(--ink)');
    expect(html).toContain('.notice h3{font-weight:bold;font-variant:small-caps}');
    expect(html).toContain('SonarQube passed on <code>4f2a91c</code>');
    expect(html).toContain('Receipt <code>6130779f09f230caf8b64da9c209eb6cc02c0b94ee57fd875a0d3e80956f3427</code>');
    expect(html).toContain('A year could have been subtracted by add, but the new test now catches that change.');
    expect(notices).not.toContain('The tests now catch a change from');
    expect(html).toContain('https://github.com/date-fns/date-fns/pull/4349">Already reported upstream');
    expect(html).toContain('Latest hash: <code>3f5c6a13ad1a</code>');
    expect(html).toContain('Every number on this page comes from the run\'s records.');
    expect(html).not.toMatch(/<h2>(What went wrong|Suggested fixes)|No phase recorded|Chai breaks|Rain stopped play|for \d+ years|gradient|border-radius|box-shadow|@import|<script|<img/i);
    expect(html).toContain('width=device-width, initial-scale=1');
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toMatch(/@media\(max-width: 35rem\).*\.numbers\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/);
    const md = renderReport(facts);
    expect(md).toContain('Already reported upstream: A fix is already open upstream.');
    expect(md).toContain('The mocked value cannot come from a real date…');
    expect(md).toContain('add: 2 mutants, opened 19:46; added tests: 1, added lines: 6.');
  });

  it('puts sign-in before review and separates unreached from unfinished survivors', () => {
    const facts = fixture('bad');
    const html = renderPage(facts);
    expect(html).toContain('<h1>Sign-in needed. No pull requests opened.</h1>');
    expect(html).toContain('<h2>Needs you</h2><ol><li>Sign in to Claude: run claude auth login.');
    expect(html).toContain('1 tested survivor is waiting for review');
    expect(html).toContain('Claude has been signed out since 00:42.');
    expect(html).toContain('2 never reached · 1 unfinished');
    expect(html).toContain('<th scope="row">Not out</th><td>Started but unfinished: add.');
    expect(html).not.toMatch(/<h2>(Holes closed|Suggested fixes)|Review \d+ pull request|Every number on this page/);
    expect(html.match(/claude auth login/g)).toHaveLength(1);
    const withPrs = renderPage({ ...facts, shipping: fixture('rough').shipping }, 'a');
    expect(withPrs.indexOf('Sign in to Claude:')).toBeLessThan(withPrs.indexOf('Review 3 pull requests'));
    expect(withPrs.indexOf('Review 3 pull requests')).toBeLessThan(withPrs.indexOf('SonarQube failed'));
  });

  it('selects each fixed headline only when the corresponding facts are present', () => {
    const bad = fixture('bad');
    const good = fixture('good');
    const [issue] = bad.accountIssues;
    if (!issue) throw new Error('Missing account issue fixture');
    const quiet = { ...bad, pauses: [], waits: [], leftUnfinished: [], accountIssues: [] };
    expect(frontStory(quiet).headline).toBe('A quiet shift. No pull requests opened.');
    expect(frontStory({ ...quiet, incidents: [{ time: bad.shift.start, text: 'A phase failed.' }] }).headline).toBe('A rough shift. No pull requests opened.');
    expect(frontStory({ ...quiet, accountIssues: [issue] }).headline).toBe('Sign-in needed. No pull requests opened.');
    expect(frontStory({ ...quiet, accountIssues: [{ ...issue, state: 'Sign-in expired' }] }).headline).toBe('Sign-in needed. No pull requests opened.');
    expect(frontStory({ ...quiet, accountIssues: [{ ...issue, state: 'Token refused' }] }).headline).toBe('An account needs attention. No pull requests opened.');
    const recovered = { ...quiet, accountIssues: [{ ...issue, end: bad.finished }] };
    expect(frontStory(recovered).headline).toBe('A rough shift. No pull requests opened.');
    expect(renderPage(recovered)).toContain('Claude was signed out from 00:42 to 01:30.');
    expect(renderPage(recovered)).not.toContain('claude auth login');
    expect(frontStory({ ...good, counts: { ...good.counts, killed: 0 } }).headline).toBe('12 test PRs opened.');
    expect(frontStory({ ...good, counts: { ...good.counts, killed: 1 } }).headline).toBe('1 mutant buried.');
    expect(frontStory(good).headline).toBe('24 mutants buried.');
  });

  it('uses a real scorecard and keeps a 15-minute outage separate from a four-hour provider pause', () => {
    const html = renderPage(fixture('rough'));
    expect(html).toContain('Crew 3/4 in 9.0 hours');
    expect(html).toContain('after a 4-hour interruption');
    expect(html).toContain('Rain stopped play 04:30–08:30');
    expect(html).toContain('00:50 to 01:05 (15 min): Internet connection lost.');
    expect(html).not.toContain('Chai breaks');
    expect(html).toContain('Third umpire overruled 1 time');
    expect(html).toContain('The assertion checks the mock rather than the real return value…');
    expect(html).not.toContain('It cannot support the claim');
    expect(html).toContain('Restarted at 03:48 after the process was stopped; 21 finished steps kept, nothing redone among those steps.');
    expect(html).toContain('Skipped sub after a permission stop in reviewer.');
    expect(html).toContain('Retried sub after the permission stop.');
    expect(html).toContain('09:10 — set 1:1');
    expect(html).toContain('<h2>Suggested fixes</h2>');
    expect(html).toContain('Preserve the date subclass when the amount is invalid.');
    expect(html).toContain('https://github.com/date-fns/date-fns/pull/4349">Already reported upstream');
    expect(html).toContain('32 │ if ((<u>years + year</u>) !== 0) {</code><h3>add</h3>');
    expect(html).toContain('62 │ return addDays(date,  <u>-amount</u>);</code><h3>sub</h3>');
    expect(html).toContain('23 │ return <u>left &lt; right</u>;</code><h3>isBefore</h3>');
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  });

  it('counts a provider pause below 30 minutes as chai and exactly 30 minutes as rain', () => {
    const facts = fixture('rough');
    const [pause] = facts.pauses;
    if (!pause) throw new Error('Missing pause fixture');
    const min = 60_000;
    const short = { ...pause, end: pause.start + 29 * min, lengthMs: 29 * min };
    const long = { ...pause, start: short.end, end: short.end + 30 * min, lengthMs: 30 * min };
    const html = renderPage({ ...facts, pauses: [short, long] }, 'a');
    const table = region(html, '<table>', '</table>');
    expect(table).toContain('Chai breaks: 1, 29 min');
    expect(table).toContain('Rain stopped play 04:59–05:29');
    expect(table.match(/Rain stopped play/g)).toHaveLength(1);
    expect(html.replace(table, '')).not.toMatch(/chai/i);
  });

  it.each(['a', 'b'] as const)('escapes all text and prevents unsafe links in variant %s', (variant) => {
    const facts = fixture('good');
    const [first, second, third, ...rest] = facts.shipping;
    const [hole, ...holes] = facts.holes;
    if (!first || !second || !third || !hole) throw new Error('Missing PR fixtures');
    const html = renderPage({ ...facts, target: 'date<&>"\'', nightLogName: 'night <&>".log', shipping: [
      { ...first, gate: 'failed', pr: { ...first.pr, url: 'https://example.test/?q="&v=<x>' } },
      { ...second, gate: 'no-verdict', pr: { ...second.pr, url: 'javascript:alert(9)' } },
      { ...third, file: 'src/<&>"/index.ts', pr: { url: '//example.test/', number: null } }, ...rest,
    ], holes: [{ ...hole, line: 62, column: 10, endLine: 63, endColumn: 2,
      original: '  return <script>code & "test"\n  continuation;', mutation: '  return 0;' }, ...holes], wording: { headline: null, opening: null,
      holes: ['The add test now catches "wrong" & unexpected arithmetic.', 'The compareAsc test now catches 7654321 errors.', '<img src=x onerror=alert(1)>'] },
    pauses: [{ start: facts.shift.start, end: facts.finished, lengthMs: 3_600_000, failures: [{
      start: facts.shift.start, until: facts.finished, role: 'writer', step: 0, end: null, reason: '<b>Out & "down"',
    }] }], incidents: [{ time: facts.finished, text: '<script> & "reason"' }] }, variant);
    expect(html).toContain('date&lt;&amp;&gt;&quot;&#39;');
    expect(html).toContain('href="./night%20%3C%26%3E%22.log">night &lt;&amp;&gt;&quot;.log');
    expect(html).toContain('href="https://example.test/?q=&quot;&amp;v=&lt;x&gt;"');
    expect(html).toContain('The add test now catches &quot;wrong&quot; &amp; unexpected arithmetic.');
    expect(html).toContain('&lt;script&gt; &amp; &quot;reason&quot;');
    expect(html).toContain('62 │ return <u>&lt;script&gt;code &amp; &quot;test&quot;</u></code>');
    expect(html).not.toContain('continuation;');
    expect(region(html, '<table>', '</table>')).toContain('<td>&lt;b&gt;Out &amp; &quot;down&quot;</td>');
    if (variant === 'a') expect(region(html, '<ul class="classifieds"', '</ul>')).toContain('Local PR for &lt;&amp;&gt;&quot;');
    expect(html).not.toMatch(/href="(?:javascript:|\/\/)|<script|<img|7654321/);
  });

  it.each(['24', '٤٢', '7654321'])('rejects an inscription with %s absent from its own PR evidence', (number) => {
    const facts = fixture('good');
    const html = renderPage({ ...facts, wording: { headline: null, opening: null, holes: [`The add test now catches ${number} errors.`] } });
    expect(html).not.toContain(`${number} errors`);
    expect(html).not.toContain('The tests now catch a change from');
  });

  it('shortens validated notice wording at a word boundary and rejects gap age claims', () => {
    const facts = fixture('good');
    const short = 'The new test for add now catches a change that would cause it to subtract a year instead of adding';
    const html = renderPage({ ...facts, wording: { headline: null, opening: null, holes: [
      `${short} the requested amount.`, 'The compareAsc test now catches a problem that went unnoticed for many years.',
    ] } });
    expect(html).toContain(`${short}…</p>`);
    expect(html).not.toContain('the requested amount');
    expect(html).not.toContain('went unnoticed for many years');
  });

  it('uses only recorded facts in the two-column classifieds', () => {
    const facts = fixture('rough');
    const [first, failed, passed] = facts.shipping;
    if (!first || !failed || !passed) throw new Error('Missing shipment fixtures');
    const a = renderPage(facts, 'a');
    const classifieds = region(a, '<ul class="classifieds"', '</ul>');
    expect(a).toContain('.classifieds{columns:2;');
    expect(classifieds).toContain('Alliance invited for <a href="https://example.test/pull/3">PR #3</a>: 9 lines, tests only, SonarQube-passed, seeks merge-minded maintainer.');
    expect(classifieds).toContain('Alliance invited for <a href="https://example.test/pull/2">PR #2</a>: 10 lines, tests only. SonarQube objected; see Needs you.');
    const partial = region(renderPage({ ...facts, shipping: [
      { ...passed, gate: 'no-verdict' }, { ...first, survivors: [], gate: 'not-run',
        detail: { function: 'add', openedAt: null, addedTests: null, addedLines: null, mutants: 0 } }, { ...failed, pending: true },
    ] }, 'a'), '<ul class="classifieds"', '</ul>');
    expect(partial).toContain('PR #3</a>: 9 lines, tests only. SonarQube yet to respond.');
    expect(partial).toContain('PR #1</a>: seeks merge-minded maintainer.');
    expect(partial).toContain('PR #2</a>: seeks merge-minded maintainer.');
    expect(partial).not.toMatch(/SonarQube-passed|SonarQube objected|10 lines/);
  });

  it.each(['good', 'bad', 'rough'] as const)('keeps variant A compact in the %s edition', (name) => {
    const facts = fixture(name);
    const a = renderPage(facts, 'a');
    const b = renderPage(facts, 'b');
    const table = region(a, '<table>', '</table>');
    const strip = region(table, '<div class="strip" tabindex="0">', '</div>');
    const frames = facts.logFrames ?? [];
    expect(strip.match(/<blockquote>/g) ?? []).toHaveLength(frames.length);
    for (const { text } of frames) expect(strip).toContain(`“${text.replaceAll('>', '&gt;').replaceAll("'", '&#39;')}”`);
    if (frames.length) {
      expect(table).toContain('From the night log');
      expect(table).not.toMatch(/>Run rate<|>Not out</);
    } else expect(table).toContain('Run rate');
    expect(a).not.toContain('class="pr-links"');
    expect(b.includes('class="pr-links"')).toBe(facts.shipping.length > 0);
    expect(b).not.toMatch(/class="strip"|Alliance invited/);
    expect(region(a, '<dl class="numbers">', '</dl>')).toBe(region(b, '<dl class="numbers">', '</dl>'));
    expect(topLevelSections(a)).toBeLessThanOrEqual(topLevelSections(b) + 1);
  });

  it('clips overlapping waits and pauses without double-counting or making up work in gaps', () => {
    const m = 60_000;
    const timeline = buildTimeline(0, 10 * m, [
      { phase: 'scan', start: -m, end: 3 * m }, { phase: 'write', start: 4 * m, end: 7 * m },
      { phase: 'pause', start: 5 * m, end: 8 * m }, { phase: 'network', start: 7 * m, end: 7 * m + 10 },
      { phase: 'ship', start: 8 * m, end: null },
    ]);
    expect(timeline.map(({ phase }) => phase)).toEqual(['scan', 'unknown', 'write', 'pause', 'network', 'pause', 'ship']);
    const totals = timelineTotals(timeline);
    expect(totals).toContainEqual({ phase: 'network', name: 'Waiting for the network', ms: 10 });
    expect(totals.reduce((sum, item) => sum + item.ms, 0)).toBe(10 * m);
  });

  it('regenerates either saved report next to JSON without modifying the input or ledger', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gs-page-'));
    const input = join(cwd, 'report.json');
    const ledger = join(cwd, 'proof-ledger.sqlite');
    const facts = fixture('good');
    const json = JSON.stringify(facts);
    try {
      writeFileSync(input, json);
      writeFileSync(ledger, 'ledger placeholder');
      for (const [args, variant] of [[[], 'b'], [['--variant', 'a'], 'a'], [['--variant', 'b'], 'b']] satisfies [string[], Variant][]) {
        const output = runReportPage([input, ...args]);
        expect(output).toBe(join(cwd, 'report.html'));
        expect(readFileSync(output, 'utf8')).toBe(renderPage(facts, variant));
      }
      for (const args of [[], [input, '--variant'], [input, '--variant', 'c'], [input, '--wrong', 'a'], [input, '--variant', 'a', 'extra']]) {
        expect(() => runReportPage(args)).toThrow('Usage:');
      }
      expect(() => renderSavedReport(join(cwd, 'report.html'))).toThrow('Usage:');
      expect(readFileSync(input, 'utf8')).toBe(json);
      expect(readFileSync(ledger, 'utf8')).toBe('ledger placeholder');
      expect(readdirSync(cwd).sort()).toEqual(['proof-ledger.sqlite', 'report.html', 'report.json']);
    } finally { rmSync(cwd, { force: true, recursive: true }); }
  });
});
