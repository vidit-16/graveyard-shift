import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderSavedReport, runReportPage } from './cli.js';
import type { Facts } from './facts.js';
import { mutationSentence } from './notices.js';
import { frontStory, renderPage } from './page.js';
import { renderReport } from './render.js';
import { buildTimeline, timelineTotals } from './timeline.js';

function fixture(name: 'good' | 'bad' | 'rough'): Facts {
  return JSON.parse(readFileSync(new URL(`./test/${name}.json`, import.meta.url), 'utf8')) as Facts;
}

const region = (html: string, start: string, end: string) => html.split(start)[1]?.split(end)[0] ?? '';

describe('the night edition', () => {
  it('keeps twelve distinct, factual notices compact and hides empty sections', () => {
    const facts = fixture('good');
    const html = renderPage(facts);
    const notices = region(html, '<h2>Holes closed</h2>', '</section>');
    const sentences = [...notices.matchAll(/<p class="mutation">([^<]+)<\/p>/g)].map((match) => match[1]);
    expect(sentences).toHaveLength(12);
    expect(new Set(sentences).size).toBe(sentences.length);
    expect(notices.split('<details>')[0]?.match(/class="notice"/g)).toHaveLength(6);
    expect(region(notices, '<details><summary>and 6 more</summary>', '</details>').match(/class="notice"/g)).toHaveLength(6);
    expect(html).toContain('Review 12 PRs: 72 lines total, tests only, about 12 minutes.');
    expect(html).toContain('Night Edition · IST · ₹0');
    expect(html).toContain('date-fns · <time>2026-01-01</time> · 00:30–01:30');
    expect(html).toContain("A mutant is a small deliberate bug. A survivor is one your tests didn't notice.");
    expect(html).toContain('60% → 80%');
    expect(html).toContain('12 files touched');
    expect(notices).toContain('This line has been here since 2019. Until tonight, no test would notice if it broke.');
    expect(notices).toContain('Until tonight, no test would notice if this line broke.');
    expect(notices).toContain('32 │ if ((<u>years + year</u>) !== 0) {');
    expect(notices).toContain('75 │ while (day <u>&lt;=</u> end) {');
    expect(notices).toContain('51 │ if (diff === 0) return <u>0</u>;');
    expect(notices).toContain('62 │ return <u>constructFrom(options?.in || date, NaN)</u>;');
    expect(notices).toContain('If `years + year` became `years - year` in add, the expression would subtract');
    expect(notices).toContain('SonarQube passed on <code>4f2a91c</code>');
    expect(notices).toContain('Receipt <code>6130779f09f230caf8b64da9c209eb6cc02c0b94ee57fd875a0d3e80956f3427</code>');
    expect(html).toContain('Per survivor: writer 1.4 min, verifier 2.0 min, reviewer 0.7 min; shipping 5.1 min per PR.');
    expect(html).toContain('Latest hash: <code>3f5c6a13ad1a</code>');
    expect(html).not.toMatch(/<h2>What went wrong|Chai breaks|Rain stopped play|gradient|box-shadow|@import|<script|<img/i);
    const md = renderReport(facts);
    expect(md).toContain('Already reported upstream: A fix is already open upstream.');
    expect(md).toContain('The mocked value cannot come from a real date…');
    expect(md).toContain('add: 2 mutants, opened 19:46; added tests: 1, added lines: 6.');
  });

  it('uses at least 16px body text and 14px secondary text at both widths', () => {
    const html = renderPage(fixture('good'));
    const css = region(html, '<style>', '</style>');
    const root = Number(/:root\{[^}]*font-size:([\d.]+)px/.exec(css)?.[1]);
    const body = Number(/\bbody\{[^}]*font:([\d.]+)rem\//.exec(css)?.[1]);
    expect(root * body).toBeGreaterThanOrEqual(16);
    for (const size of css.matchAll(/font-size:([\d.]+)rem/g)) expect(Number(size[1]) * root).toBeGreaterThanOrEqual(14);
    expect(css.match(/\bbody\{/g)).toHaveLength(1);
    expect(html).toContain('width=device-width, initial-scale=1');
    expect(css).toContain('overflow-wrap:anywhere');
    expect(css).toMatch(/@media\(max-width: 35rem\).*\.numbers\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/);
    expect(html.indexOf('<h2>Needs you')).toBeLessThan(html.indexOf('class="numbers"'));
    expect(html.indexOf('class="numbers"')).toBeLessThan(html.indexOf('<h2>Scorecard'));
  });

  it('shows a measured, unchanged baseline and an actionable sign-in on a bad night', () => {
    const html = renderPage(fixture('bad'));
    expect(html).toContain('<h1>Sign-in needed. No pull requests opened.</h1>');
    expect(html).toContain('<h2>Needs you</h2><ol><li>Sign in to Claude: run claude auth login.');
    expect(html).toContain('1 tested survivor is waiting for review');
    expect(html).toContain('70% · unchanged (nothing shipped)');
    expect(html).toContain('<dt>Never reached</dt><dd>2</dd>');
    expect(html).toContain('<th scope="row">Not out</th><td>1 survivor started but unfinished.');
    expect(html).toContain('3 survivors left. Next night starts with <code>src/add/index.ts</code>, ranked by Git churn and mutation kind.');
    expect(html).not.toMatch(/<h2>(Holes closed|Let go)|Review \d+ PR|Average time|not measured/);
    expect(html.match(/claude auth login/g)).toHaveLength(1);
  });

  it('orders account, push, gate, bug and review actions and keeps the recorded details', () => {
    const rough = fixture('rough');
    const html = renderPage({ ...rough, accountIssues: fixture('bad').accountIssues });
    const needs = region(html, '<aside class="needs">', '</aside>');
    const actions = ['Sign in to Claude:', 'Push failed for subDays:', 'SonarQube failed for sub', 'Check the upstream report for', 'Review 3 PRs:'];
    const positions = actions.map((text) => needs.indexOf(text));
    expect(positions[0]).toBeGreaterThan(-1);
    expect(positions.every((position, index) => index === 0 || position > (positions[index - 1] ?? -1))).toBe(true);
    expect(needs).toContain('GitHub refused the push: the token lacks write access. Push the branch graveyard-shift/2026-01-02/subDays or rerun shipping (about 1 minute to start).');
    expect(needs).toContain('The crew tried one repair; the gate still fails. Check <a href="https://example.test/pull/2">PR #2</a> and <a href="https://sonarcloud.io/dashboard?id=fixture&amp;pullRequest=2">SonarQube</a>');
    expect(needs).toContain('new_coverage: 72% (threshold 80%).');
    expect(needs).toContain('Preserve the date subclass when the amount is invalid.');
    expect(needs).toContain('https://github.com/date-fns/date-fns/pull/4349">Already reported upstream');
    expect(needs).toContain('Review 3 PRs: 26 lines total, tests only, about 3 minutes.');
    expect(html).toContain('Crew 3/2 in 9.0 hours');
    expect(html).toContain('ranked by SonarQube and Git churn');
    const wrong = region(html, '<h2>What went wrong</h2>', '</section>');
    expect(wrong).toContain('00:50 to 01:05 (15 min): Internet connection lost.');
    expect(wrong).toContain('04:30 to 08:30 (4 hours):');
    expect(wrong).toContain('Restarted at 03:48 after the process was stopped; 21 finished steps kept, nothing redone among those steps.');
    expect(wrong).toContain('Skipped sub after a permission stop in reviewer.');
    expect(wrong).toContain('Retried sub after the permission stop.');
    expect(wrong).toContain('09:10 — set 1:1');
    expect(html.match(/>Night log<\/a>/g)).toHaveLength(1);
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    const letGo = region(html, '<h2>Let go</h2>', '</section>');
    expect(letGo).toContain('The assertion checks the mock rather than the real return value.');
    expect(letGo).toContain('Both expressions return the same day.');
    expect(html.match(/The assertion checks the mock/g)).toHaveLength(1);
    expect(html).not.toContain('It cannot support the claim.');
  });

  it('caps wickets at all out and collapses further let-go entries', () => {
    const facts = fixture('rough');
    const rejected = facts.outcomes.find(({ verdict }) => verdict === 'rejected-by-reviewer');
    if (!rejected) throw new Error('Missing rejected fixture');
    const extra = Array.from({ length: 8 }, (_, i) => ({ ...rejected, key: `extra-${String(i)}`, label: `extra-${String(i)}` }));
    const html = renderPage({ ...facts, outcomes: [...facts.outcomes, ...extra] });
    expect(html).toContain('Crew 3 all out in 9.0 hours');
    expect(html).toContain('10 survivors tried but not killed');
    const letGo = region(html, '<h2>Let go</h2>', '</section>');
    expect(letGo.split('<details>')[0]?.match(/<li>/g)).toHaveLength(5);
    expect(letGo).toContain('<details><summary>and 6 more</summary>');
  });

  it('describes only consequences supported by the mutation and falls back to the replacement', () => {
    const hole = { key: 'change', label: 'change', line: 1, endLine: 1, column: 8, endColumn: 12 };
    const text = (original: string, mutation: string, mutator: string, replacement: string, endColumn = 12) =>
      mutationSentence({ ...hole, endColumn, original, mutation, mutator, replacement }, 'example');
    expect(text('return true;', 'return false;', 'BooleanLiteral', 'false')).toContain('the boolean value would flip');
    expect(text('return a?.b;', 'return a.b;', 'OptionalChaining', 'a.b')).toContain('would no longer short-circuit');
    expect(text('return "hi";', 'return "";', 'StringLiteral', '""')).toContain('the string would be empty');
    expect(mutationSentence({ key: 'comparison', label: 'comparison', original: 'return a < b;', mutation: 'return a <= b;',
      line: 1, endLine: 1, column: 10, endColumn: 11, replacement: '<=' }, 'example')).toContain('the comparison would include equality');
    expect(text('return a();', 'return b();', 'MethodExpression', 'b()', 11)).toBe('If `a()` became `b()` in example, a test would now fail.');
  });

  it('distinguishes recovered accounts and does not claim a repair without a record', () => {
    const bad = fixture('bad');
    const [issue] = bad.accountIssues;
    if (!issue) throw new Error('Missing account issue fixture');
    const quiet = { ...bad, pauses: [], waits: [], leftUnfinished: [], accountIssues: [], outstanding: [] };
    expect(frontStory(quiet).headline).toBe('A quiet shift. No pull requests opened.');
    expect(renderPage(quiet)).not.toContain('<h2>Needs you</h2>');
    expect(frontStory({ ...quiet, accountIssues: [{ ...issue, state: 'Sign-in expired' }] }).headline).toBe('Sign-in needed. No pull requests opened.');
    const recovered = renderPage({ ...quiet, accountIssues: [{ ...issue, end: bad.finished }] });
    expect(recovered).toContain('Claude was signed out from 00:42 to 01:30.');
    expect(recovered).not.toContain('claude auth login');
    const rough = fixture('rough');
    expect(renderPage({ ...rough, shipping: rough.shipping.map((item) => ({ ...item, repairAttempted: false })) })).not.toContain('tried one repair');
  });

  it('escapes mutation text and labels, and prevents unsafe links', () => {
    const facts = fixture('good');
    const [first, second, ...rest] = facts.shipping;
    const [hole, ...holes] = facts.holes;
    if (!first || !second || !hole) throw new Error('Missing PR fixture');
    const html = renderPage({ ...facts, target: 'date<&>"\'', nightLogName: 'night <&>".log', shipping: [
      { ...first, pr: { ...first.pr, url: 'https://example.test/?q="&v=<x>' } },
      { ...second, pr: { ...second.pr, url: 'javascript:alert(9)' } }, ...rest,
    ], holes: [{ key: hole.key, label: hole.label, line: 62, column: 10, endLine: 63, endColumn: 15,
      original: '  return <script>code & "test"\n  continuation;', mutation: '  return 0;', replacement: '0' }, ...holes],
    wording: { headline: null, opening: null, holes: ['<img src=x onerror=alert(1)>'] },
    incidents: [{ time: facts.finished, text: '<script> & "reason"' }] });
    expect(html).toContain('date&lt;&amp;&gt;&quot;&#39;');
    expect(html).toContain('href="./night%20%3C%26%3E%22.log">Night log');
    expect(html).toContain('href="https://example.test/?q=&quot;&amp;v=&lt;x&gt;"');
    expect(html).toContain('&lt;script&gt; &amp; &quot;reason&quot;');
    expect(html).toContain('62 │ return <u>&lt;script&gt;code &amp; &quot;test&quot;</u></code>');
    expect(html).not.toMatch(/href="(?:javascript:|\/\/)|<script|<img/);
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

  it('regenerates a saved report next to JSON without modifying the input or ledger', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gs-page-'));
    const input = join(cwd, 'report.json');
    const ledger = join(cwd, 'proof-ledger.sqlite');
    const facts = fixture('good');
    const json = JSON.stringify(facts);
    try {
      writeFileSync(input, json);
      writeFileSync(ledger, 'ledger placeholder');
      const output = runReportPage([input]);
      expect(output).toBe(join(cwd, 'report.html'));
      expect(readFileSync(output, 'utf8')).toBe(renderPage(facts));
      for (const args of [[], [input, 'extra'], ['', 'extra']]) expect(() => runReportPage(args)).toThrow('Usage:');
      expect(() => renderSavedReport(join(cwd, 'report.html'))).toThrow('Usage:');
      expect(readFileSync(input, 'utf8')).toBe(json);
      expect(readFileSync(ledger, 'utf8')).toBe('ledger placeholder');
      expect(readdirSync(cwd).sort()).toEqual(['proof-ledger.sqlite', 'report.html', 'report.json']);
    } finally { rmSync(cwd, { force: true, recursive: true }); }
  });
});
