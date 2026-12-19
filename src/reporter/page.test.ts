import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderSavedReport } from './cli.js';
import type { Facts } from './facts.js';
import { frontStory, renderPage } from './page.js';
import { renderReport } from './render.js';
import { buildTimeline, timelineTotals } from './timeline.js';

function fixture(name: 'good' | 'bad'): Facts {
  return JSON.parse(readFileSync(new URL(`./test/${name}.json`, import.meta.url), 'utf8')) as Facts;
}

describe('report page', () => {
  it('renders a good night with twelve stones, compact links, validated wording, and no incident heading', () => {
    const facts = fixture('good');
    const html = renderPage(facts);
    expect(html.match(/class="grave"/g)).toHaveLength(12);
    expect(html).toContain('24 mutants buried.');
    expect(html).toContain('Review 12 pull requests');
    expect(html).toContain('Added lines in total: 72.');
    expect(html).toContain('2 mutants, died 19:46');
    expect(html).toContain('60% → 80%');
    expect(html).toContain('A year could have been subtracted by add, but the new test now catches that change.');
    expect(html).toContain('The tests now catch a change from return 0 to return -1 at compareAsc: equal dates.');
    expect(html).toContain('<a href="file:///fixture/subDays.md">Local pull request</a><br>SonarQube not run');
    expect(html).toContain('SonarQube passed');
    expect(html).toContain('Nothing went wrong.');
    expect(html).not.toContain('<h2>What went wrong</h2>');
    expect(html).toContain('https://github.com/date-fns/date-fns/pull/4349">Already reported upstream');
    expect(html).toContain('The mocked value cannot come from a real date…');
    expect(html).not.toMatch(/The writer’s explanation|This claim does not need a test|<script|<img|@import/);
    const md = renderReport(facts);
    expect(md).toContain('Already reported upstream: A fix is already open upstream.');
    expect(md).toContain('The mocked value cannot come from a real date…');
    expect(md).toContain('add: 2 mutants, opened 19:46; added tests: 1, added lines: 6.');
  });

  it('reports sign-in and unfinished work without inventing PRs, and gives a timeline text alternative', () => {
    const facts = fixture('bad');
    const html = renderPage(facts);
    const headline = 'Nobody could sign in, so nothing was buried.';
    const lede = 'Claude was signed out from 19:12, and 1 tested survivor is still waiting for review.';
    expect(html).toContain(`<h1>${headline}</h1><p class="lede">${lede}</p>`);
    expect(html).toContain('<h2>Needs you</h2><ol><li>Sign in to Claude: run claude auth login.');
    expect(html).toContain('Claude has been signed out since 19:12.');
    expect(html).toContain('19:12 to 19:55 (43 min): the reviewer could not run: Claude Code isn&#39;t signed in (1 try).');
    const md = renderReport(facts);
    expect(md.startsWith(`# ${headline}\n\n${lede}\n\n## Results`)).toBe(true);
    expect(md).toContain('## Needs you\n\n- Sign in to Claude: run claude auth login.');
    expect(md).toContain('Claude has been signed out since 19:12.');
    expect(md).toContain("19:12 to 19:55 (43 min): the reviewer could not run: Claude Code isn't signed in (1 try).");
    for (const report of [html, md]) {
      expect(report.match(/claude auth login/g)).toHaveLength(1);
      expect(report).not.toMatch(/That stretch took|could not run:[^\n<]*\.;/);
    }
    expect(html).toContain('2 never reached');
    expect(html).toContain('1 unfinished');
    expect(html).not.toMatch(/<h2>Obituaries|None recorded|model work was blocked/);
    expect(html).toContain('role="img" aria-label="Scanning from 19:00 to 19:05 (5 min); Waiting for the network from 19:05 to 19:05 (&lt;1 min);');
    expect(html).toContain('class="network" style="flex-grow:10000"');
    expect(html).toContain('Waiting for the network, &lt;1 min');
    expect(html).toContain('Paused, 43 min');
    expect(html).toContain('19:12 — add');
  });

  it('uses quiet, disrupted, account, sign-in, opened-PR and killed-mutant templates only when supported', () => {
    const bad = fixture('bad');
    const good = fixture('good');
    const issue = bad.accountIssues[0];
    if (!issue) throw new Error('Missing account issue in fixture');
    const quiet = { ...bad, pauses: [], waits: [], leftUnfinished: [], accountIssues: [] };
    expect(frontStory(quiet)).toEqual({ headline: 'A quiet shift. No pull requests opened.', lede: 'There are no test changes to review.' });
    expect(frontStory({ ...quiet, incidents: [{ time: bad.shift.start, text: 'A phase failed.' }] }).headline).toBe('A rough shift. No pull requests opened.');
    expect(frontStory({ ...quiet, accountIssues: [issue] }).headline).toBe('Nobody could sign in, so nothing was buried.');
    expect(frontStory({ ...quiet, accountIssues: [{ ...issue, reviews: [] }] }).lede).toBe('Claude has been signed out since 19:12.');
    expect(frontStory({ ...quiet, accountIssues: [{ ...issue, state: 'Sign-in expired' }] }).headline).toBe('Nobody could sign in, so nothing was buried.');
    expect(frontStory({ ...quiet, accountIssues: [{ ...issue, state: 'Token refused' }] }).headline).toBe('An account needs attention. No pull requests opened.');
    const recovered = { ...quiet, accountIssues: [{ ...issue, end: bad.finished }] };
    expect(frontStory(recovered).headline).toBe('A rough shift. No pull requests opened.');
    for (const render of [renderPage, renderReport]) {
      expect(render(recovered)).toContain('Claude was signed out from 19:12 to 20:00.');
      expect(render(recovered)).not.toContain('claude auth login');
    }
    expect(frontStory({ ...good, counts: { ...good.counts, killed: 0 } }).headline).toBe('12 test PRs opened.');
    expect(frontStory({ ...good, counts: { ...good.counts, killed: 1 } }).headline).toBe('1 mutant buried.');
    expect(frontStory(good).headline).toBe('24 mutants buried.');
    expect(frontStory({ ...quiet, waits: bad.waits }).headline).not.toContain('long network wait');
    const quarter = (bad.finished - bad.shift.start) / 4;
    const start = bad.shift.start;
    const wait = { start, end: start + quarter, lengthMs: quarter, reason: 'Offline', phase: 'network' as const };
    expect(frontStory({ ...quiet, waits: [wait] }).headline).not.toContain('long network wait');
    expect(frontStory({ ...quiet, waits: [{ ...wait, end: wait.end + 1 }] }).headline).toContain('A long network wait slowed the night.');
    expect(frontStory({ ...quiet, waits: [{ ...wait, end: wait.end + 1, phase: 'retry' }] }).headline).toContain('A long wait before retrying');
    expect(frontStory({ ...bad, waits: [{ ...wait, end: wait.end + 1 }] }).headline)
      .toBe('Nobody could sign in, so nothing was buried. A long network wait slowed the night.');
    const pauses = bad.pauses.map((pause) => ({ ...pause, failures: pause.failures.map((failure) => ({ ...failure, reason: 'Service unavailable.' })) }));
    expect(frontStory({ ...bad, pauses }).headline)
      .toBe('Nobody could sign in, so nothing was buried. A long pause slowed the night.');
  });

  it('escapes facts and validated wording, rejects invented model numbers and blocks non-fact links', () => {
    const facts = fixture('good');
    const [first, second, third, ...rest] = facts.shipping;
    if (!first || !second || !third) throw new Error('Missing PR fixtures');
    const html = renderPage({ ...facts, target: 'date<&>"\'', nightLogName: 'night <&>".log', shipping: [
      { ...first, gate: 'failed', pr: { ...first.pr, url: 'https://example.test/?q="&v=<x>' } },
      { ...second, gate: 'no-verdict', pr: { ...second.pr, url: 'javascript:alert(9)' } },
      { ...third, pr: { ...third.pr, url: '//example.test/' } }, ...rest,
    ], wording: { headline: null, opening: null, holes: ['The add test now catches "wrong" & unexpected arithmetic.',
      'The compareAsc test now catches 7654321 errors.', '<img src=x onerror=alert(1)>'] },
    incidents: [{ time: facts.finished, text: '<script> & "reason"' }] });
    expect(html).toContain('date&lt;&amp;&gt;&quot;&#39;');
    expect(html).toContain('href="./night%20%3C%26%3E%22.log">night &lt;&amp;&gt;&quot;.log');
    expect(html).toContain('href="https://example.test/?q=&quot;&amp;v=&lt;x&gt;"');
    expect(html).toContain('The add test now catches &quot;wrong&quot; &amp; unexpected arithmetic.');
    expect(html).toContain('&lt;script&gt; &amp; &quot;reason&quot;');
    expect(html).toContain('SonarQube failed');
    expect(html).toContain('SonarQube no verdict');
    expect(html).not.toMatch(/href="(?:javascript:|\/\/)|<script|<img|7654321/);
  });

  it.each(['24', '٤٢', '7654321'])('rejects an inscription with %s absent from its own PR evidence', (number) => {
    const facts = fixture('good');
    const html = renderPage({ ...facts, wording: { headline: null, opening: null, holes: [`The add test now catches ${number} errors.`] } });
    expect(html).not.toContain(`${number} errors`);
    expect(html).toContain('The tests now catch a change from');
  });

  it('uses actual reviewer reasons, including for rejected tests', () => {
    const facts = fixture('good');
    const [example] = facts.outcomes;
    if (!example) throw new Error('Missing outcome fixture');
    const html = renderPage({ ...facts, outcomes: [{ ...example, verdict: 'rejected-by-reviewer', reason: 'Invented summary.',
      reviewerReason: 'The assertion checks the mock rather than the real return value. It cannot support the claim.' }] });
    expect(html).toContain('1 rejected by the reviewer');
    expect(html).toContain('The assertion checks the mock rather than the real return value…');
    expect(html).not.toMatch(/Invented summary|It cannot support the claim/);
  });

  it('lets number boxes wrap and breaks long words instead of forcing a wide viewport', () => {
    const html = renderPage(fixture('good'));
    expect(html).toContain('width=device-width, initial-scale=1');
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toMatch(/@media\(max-width: 34rem\).*\.numbers\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/);
    expect(html).toContain('.bar span{min-width:1px');
    expect(html).not.toContain('white-space:nowrap');
  });

  it.each([[375, 2, 1], [768, 4, 2], [1200, 4, 3]])('sets wrapping grid tracks for %i px', (width, numbers, stones) => {
    const html = renderPage(fixture('good'));
    const css = html.split('<style>')[1]?.split('</style>')[0] ?? '';
    const active = css.split(/@media\(max-width: (\d+)rem\)/).reduce<string[]>((rules, part, i, pieces) => {
      if (i === 0 || (i % 2 === 0 && width <= Number(pieces[i - 1]) * 16)) rules.push(part);
      return rules;
    }, []).join('\n');
    const tracks = (name: string) => [...active.matchAll(new RegExp(`\\.${name}\\{[^}]*grid-template-columns:(?:repeat\\((\\d+),)?minmax\\(0,1fr\\)`, 'g'))].at(-1)?.[1] ?? '1';
    expect(Number(tracks('numbers'))).toBe(numbers);
    expect(Number(tracks('graves'))).toBe(stones);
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
    const json = JSON.stringify(fixture('bad'));
    try {
      writeFileSync(input, json);
      writeFileSync(ledger, 'ledger placeholder');
      const output = renderSavedReport(input);
      expect(output).toBe(join(cwd, 'report.html'));
      expect(readFileSync(output, 'utf8')).toBe(renderPage(fixture('bad')));
      expect(readFileSync(input, 'utf8')).toBe(json);
      expect(readFileSync(ledger, 'utf8')).toBe('ledger placeholder');
      expect(() => renderSavedReport(output)).toThrow('Usage:');
      expect(readdirSync(cwd).sort()).toEqual(['proof-ledger.sqlite', 'report.html', 'report.json']);
    } finally { rmSync(cwd, { force: true, recursive: true }); }
  });
});
