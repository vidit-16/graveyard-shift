import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { chatgptSignOut } from '../night/login.test-support.js';
import { humanFix } from '../night/attention.js';
import { renderSavedReport, runReportPage } from './cli.js';
import type { Facts } from './facts.js';
import { mutationSentence } from './notices.js';
import { noticeCode, prose, storyTypography } from './page-text.js';
import { frontStory, renderPage, standfirst, survivorScorecard } from './page.js';
import { problems, renderReport } from './render.js';
import { buildTimeline, timelineTotals } from './timeline.js';

function fixture(name: 'good' | 'bad' | 'rough'): Facts {
  const facts = JSON.parse(readFileSync(new URL(`./test/${name}.json`, import.meta.url), 'utf8')) as Facts;
  // The newspaper fixtures were authored for the IST clock, formerly forced by renderPage.
  return { ...facts, timeZone: 'Asia/Kolkata' };
}

const region = (html: string, start: string, end: string) => html.split(start)[1]?.split(end)[0] ?? '';
const noticeLines = (html: string) => [...html.matchAll(/<code class="notice-source" tabindex="0"(?: data-line="([^"]+)")?>(.*?)<\/code>/gs)]
  .map(([, line, code = '']) => `${line ? `${line} │ ` : ''}${code.replace(/<[^>]+>/g, '').trim()}`);

describe('the demo edition', () => {
  function demoFacts() {
    const facts = fixture('rough');
    const title = 'uses the singular for one item';
    const preview = 'pr-previews/labels-index.ts.patch';
    const otherPreview = 'pr-previews/strings-index.ts.patch';
    const demo = {
      scout: 'recorded Stryker results', killedKeys: ['one', 'two', 'three'],
      previews: [preview, otherPreview].map((file) => `PR preview (not opened): Add tests; patch saved at ${file}`),
      replies: Array.from({ length: 3 }, () => [
        'writer: recorded reply from gpt-6.2-sol on 2026-12-21',
        'reviewer: recorded reply from claude-opus-5-5 on 2026-12-21',
      ]).flat(),
      approvals: [
        { preview, titles: [title], holes: [{ key: 'one', functionName: 'itemLabel', line: 3, label: 'labels', testTitle: title,
          original: "  return count === 1 ? 'item' : 'items';", mutation: "  return false ? 'item' : 'items';" }] },
        { preview: otherPreview, titles: ['leaves an existing prefix alone'], holes: [] },
      ],
    } satisfies NonNullable<Facts['demo']>;
    return { ...facts, shift: { ...facts.shift, rehearsal: true }, analysis: 'Scout found 4 survivors in the sample library.',
      outcomes: [], holes: [], shipping: [], failedShipments: [], calls: [], demo };
  }

  it('keeps a brief lead in one column without a drop cap and protects the long lead’s first paragraph', () => {
    const facts = demoFacts();
    const html = renderPage(facts);
    expect(html).toContain('<div class="story story--short"><p>');
    const css = region(html, '<style>', '</style>');
    expect(css).toContain('.demo .story--short{columns:1;');
    expect(css).toContain('.demo .story--short p:first-child::first-letter{float:none;font:inherit;padding:0}');
    expect(css).toContain('.demo .story>p:first-child{break-inside:avoid}');
    const [outcome] = fixture('rough').outcomes;
    if (!outcome) throw new Error('Missing outcome fixture');
    const long = renderPage({ ...facts, outcomes: [{ ...outcome, verdict: 'approved',
      label: 'case '.repeat(60), key: 'example', rejections: ['Attempt 1: Reviewer rejected: Expand the example.'] }] });
    expect(long).toContain('<div class="story"><p>');
    expect(long).toContain('<p class="best-moment">');
    expect(css).toContain('.story{columns:2;');
  });

  it('heads the demo with the recorded kills and separates the preview count', () => {
    const facts = demoFacts();
    expect(renderPage(facts)).toContain('<h1>3 mutants caught.</h1><p class="standfirst">Demo: 2 pull requests previewed, none opened.</p>');
    expect(renderPage({ ...facts, demo: { ...facts.demo, killedKeys: ['one'], previews: ['one.patch'] } }))
      .toContain('<h1>1 mutant caught.</h1><p class="standfirst">Demo: 1 pull request previewed, none opened.</p>');
    expect(renderPage({ ...facts, demo: { ...facts.demo, killedKeys: [] } })).toContain('<h1>No mutants caught.</h1>');
  });

  it('prints approved test titles and mutation evidence without a PR link or a gate claim', () => {
    const html = renderPage(demoFacts());
    const notices = region(html, '<section class="deaths">', '</section>');
    expect(notices).toContain('<h2>Deaths</h2>');
    expect(notices).toContain('<h3>item<wbr>Label</h3><p>A small bug at line 3, caught by an approved test.');
    expect(notices).toContain('Caught by the test “uses the singular for one item”.');
    expect(noticeLines(notices)).toContain("3 │ return count === 1 ? &#39;item&#39; : &#39;items&#39;;");
    expect(notices).toContain('Preview only, no PR opened · <code>pr-previews/labels-index.ts.patch</code>');
    const tests = region(html, '<h2>The new tests</h2>', '</section>');
    expect(tests).toContain('<td>uses the singular for one item</td>');
    expect(tests).toContain('<td>leaves an existing prefix alone</td>');
    expect(`${notices}${tests}`).not.toMatch(/<a |SonarQube|shipped/);
    expect(region(html, '<style>', '</style>')).toContain('.demo .test-tables th:last-child,.demo .test-tables td:last-child{width:50%}');
  });

  it('promotes operator notices from the recorded demo keys without adding the example to the lead', () => {
    const facts = demoFacts();
    const [first, second] = facts.demo.approvals;
    if (!first || !second) throw new Error('Missing demo previews');
    facts.demo.approvals = [first, { ...second, holes: [{
      key: 'src/strings.ts:3:5:3:10:ArithmeticOperator:sample', label: 'string length', functionName: 'stringLength', line: 3,
      original: 'return n - 1;', mutation: 'return n + 1;', testTitle: 'tests the length',
    }] }];
    const html = renderPage(facts);
    const cards = region(html, '<h2>Deaths</h2>', '</section>').split('<article class="notice">').slice(1);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain('<h3>string<wbr>Length</h3><p class="operator-change"><code>-</code> became <code>+</code></p>');
    expect(cards[0]).toContain('<u>-</u>');
    expect(noticeLines(cards[0] ?? '')).toEqual(['3 │ return n - 1;']);
    expect(region(html, '<div class="story story--short"><p>', '</p>')).not.toContain('could become');
  });

  it('retains the front-page grid for notices and spans the numbers only when there are none', () => {
    const facts = demoFacts();
    const withNotices = renderPage(facts);
    const withoutNotices = renderPage({ ...facts, demo: { ...facts.demo, killedKeys: [], approvals: [], previews: [] } });
    expect(withNotices).toContain("grid-template-areas:'numbers story desk' 'numbers deaths desk'");
    expect(withNotices).toContain('<article class="notice">');
    expect(withNotices).toContain('<div class="desk">');
    expect(withoutNotices).not.toMatch(/<h2>(?:Deaths|The new tests)<\/h2>|<article class="notice">/);
    const css = region(withoutNotices, '<style>', '</style>');
    expect(css).toContain('.demo .front:not(:has(.notice))>*{grid-area:auto;');
    expect(css).toContain('.demo .front:not(:has(.notice)) .numbers{display:grid;grid-template-columns:repeat(6,minmax(0,1fr))');
    expect(css).toContain('@media(max-width: 40rem){\n.demo .front:not(:has(.notice)) .numbers{grid-template-columns:repeat(2,minmax(0,1fr))}');
  });

  it('condenses the recorded models and dates but keeps the preview paths', () => {
    const facts = demoFacts();
    const about = (input: Facts) => region(renderPage(input), '<h2>About the demo</h2>', '</section>');
    expect(about(facts)).toBe('<p>Recorded: the scan results, 3 replies from gpt-6.2-sol and 3 from claude-opus-5-5, on 21 December 2026. Live: the test checks, the restart, the proof ledger and this report.</p><ul><li><code>pr-previews/labels-index.ts.patch</code></li><li><code>pr-previews/strings-index.ts.patch</code></li></ul>');
    expect(about({ ...facts, demo: { ...facts.demo, replies: ['recorded reply from other-model on 2027-01-02'] } }))
      .toContain('1 reply from other-model, on 2 January 2027.');
  });
});

describe('the night edition', () => {
  it('keeps complete afternoon prose, including abbreviations and case-sensitive names', () => {
    // Verbatim prose excerpts from the afternoon outcomes, without the fenced examples.
    const stJohns = 'When clocks in St. John’s rolled back across midnight, an interval whose endpoints are both October 31 at 11:30 p.m. returned November 1 as well. The current code compares timestamps, so it includes the first occurrence of November 1 midnight even though both endpoints fall on October 31.';
    const utcDate = 'Without a context, addBusinessDays line 54 calls constructFrom(undefined, NaN), which falls through to new Date(NaN). A UTCDate input with a NaN amount therefore returns a plain Date, which contradicts the documented and typed ResultDate inferred from the arguments.';
    const week = 'Passing weekStartsOn: 6 moves it to the next week, giving \'в следующее воскресенье в 12:00\', which matches the current code. This tests the intended rule that the explicit option overrides the locale default.';
    const optionNames = 'roundingMethod and weekStartsOn are case-sensitive, e.g. in options passed to UTCDate helpers. UTCDate is not Date.';
    const facts = fixture('rough');
    const outcome = facts.outcomes[0];
    if (!outcome) throw new Error('Missing prose fixture');
    facts.outcomes = [
      { ...outcome, verdict: 'possible-bug', reason: stJohns },
      { ...outcome, key: 'utc', verdict: 'disputed', reason: utcDate },
      { ...outcome, key: 'week', verdict: 'equivalent', reviewerReason: week },
      { ...outcome, key: 'options', verdict: 'unrealistic', reviewerReason: optionNames },
    ];
    const html = renderPage(facts);
    expect(html).toContain(stJohns);
    expect(html).toContain(utcDate);
    expect(html).toContain(week.split('. This tests')[0]?.replaceAll("'", '&#39;'));
    expect(html).toContain(optionNames.split('. UTCDate')[0]);
    expect(html).not.toContain('This tests the intended rule');
    expect(html).not.toContain('UTCDate is not Date.');
  });

  it('groups proposals once and escapes inline code in prose', () => {
    const facts = fixture('rough');
    const bug = facts.outcomes.find(({ verdict }) => verdict === 'possible-bug');
    if (!bug) throw new Error('Missing possible bug');
    const proposal = { ...bug, key: 'proposal', label: 'unique claim', verdict: 'disputed' as const, reason: 'See `<script>&</script>` for evidence.' };
    const html = renderPage({ ...facts, waitingReviews: [{ key: 'proposal', kind: 'claim' }], outcomes: [...facts.outcomes, proposal] });
    const needs = region(html, '<aside class="needs">', '</aside>');
    expect(needs).toContain('Review 1 waiting proposal — about 10 minutes.</li>');
    expect(needs.match(/unique claim/g)).toHaveLength(1);
    expect(needs).toContain('<code>&lt;script&gt;&amp;&lt;/script&gt;</code>');
    expect(needs).not.toContain('`');
  });

  const harmlessList = '<h2>Harmless (the change makes no difference)</h2><details><summary>';
  const savedRun = new URL('../../brief-data/report-2026-12-20.json', import.meta.url);
  it('accounts for every judged survivor in the facts and lists unfinished work separately', () => {
    const rough = fixture('rough');
    const baseOutcome = rough.outcomes[0];
    if (!baseOutcome) throw new Error('Missing shipped outcome');
    for (const key of ['add', 'isBefore']) rough.outcomes.push({ ...baseOutcome, key });
    const roughSummary = survivorScorecard(rough);
    expect(roughSummary.killed + roughSummary.harmless + roughSummary.notKilled + roughSummary.bugClaims).toBe(rough.counts.judged);
    expect(roughSummary.unfinished).toBe(rough.counts.unfinished);
    // The original six-hour evidence is ignored by Git and may not be present in a fresh checkout.
    if (!existsSync(savedRun)) return;
    const facts = JSON.parse(readFileSync(savedRun, 'utf8')) as Facts;
    const { leftAlone, unfinished, ...counts } = survivorScorecard(facts);
    expect({ ...counts, leftAlone: leftAlone.length, unfinished }).toEqual({
      killed: 53, harmless: 6, bugClaims: 5, disputed: 2, notKilled: 1, leftAlone: 17, unfinished: 2,
    });
    expect(Object.values(counts).reduce((sum, count) => sum + count, leftAlone.length)).toBe(facts.counts.judged);
    expect(unfinished).toBe(facts.counts.unfinished);
    const html = renderPage(facts);
    const leftAloneRow = region(html, '<th scope="row">Left alone</th><td>', '</td>');
    expect(leftAloneRow).toContain('17 survivors left alone because no realistic use would show the difference.');
    expect(leftAloneRow.split('<details>')[0]?.match(/<li>/g)).toHaveLength(3);
    expect(leftAloneRow).toContain('<details><summary>and 14 more</summary>');
    expect(html).toContain('23 approved + 30 covered + 6 equivalent + 17 unrealistic + 5 not settled (older run) + 2 disputed + 1 stubborn + 2 unfinished when the shift ended = 86 survivors (84 judged).');
    expect(html).not.toContain('claim awaiting review');
    const rejections = region(html, '</tbody></table><details><summary>12 reviewer rejections across proposal attempts (tests or claims)</summary>', '</details>');
    expect(rejections.match(/<li>/g)).toHaveLength(12);
    expect(html).toContain('<a href="#possible-bugs">Check 5 possible bugs</a> — about 50 minutes.');
    expect(html).toContain('2 survivors were unfinished when the shift ended; the next shift picks them up.');
    expect(html).toContain('One got away.</p>');
    expect(html).toContain('The docs say: Use the first date’s time zone as the reference.');
    const actions = region(html, '<aside class="needs">', '</aside>');
    const briefs = region(html, '<section id="possible-bugs">', '</section>');
    expect(briefs.match(/<article aria-describedby="bug-confirmation">/g)).toHaveLength(5);
    expect(briefs).not.toContain('<details>');
    expect(actions).toMatch(/<details><summary>and \d+ more PRs<\/summary>/);
    expect(html).toContain('<details><summary>and 20 more</summary><div class="notices">');
  });
  it.each(['St. John’s', 'J. R. Smith', 'v2.1.3', 'a 2.5-hour jump', 'file.ts', '`target?.x`', '11:30 p.m. local time'])('keeps the complete sentence around %s', (term) => {
    const facts = fixture('rough');
    const outcome = facts.outcomes[0];
    if (!outcome) throw new Error('Missing prose fixture');
    const first = `This depends on ${term}, not the locale.`;
    const padded = `${'Still, '.repeat(25 - first.split(' ').length)}${first}`;
    const next = 'Both dates are the same.';
    const reasonIn = (reviewerReason: string) => {
      const html = renderPage({ ...facts, outcomes: [{ ...outcome, label: 'Example', verdict: 'equivalent', reviewerReason }] });
      return region(region(html, harmlessList, '</section>'), '</summary>', '</details>');
    };
    for (const sentence of [first, padded]) {
      expect(reasonIn(`${sentence} ${next}`)).toBe(`<ul><li>Example: ${sentence.replace('`target?.x`', '<code>target?.x</code>')}</li></ul>`);
    }
    const overLimit = `${padded.slice(0, -1)} in this case.`;
    expect(reasonIn(`${overLimit} ${next}`)).toBe(`<ul><li>Example: ${next}</li></ul>`);
  });

  it('shows three whole short reasons per group and collapses the rest', () => {
    const facts = fixture('rough');
    const base = facts.outcomes[0];
    if (!base) throw new Error('Missing outcome fixture');
    facts.outcomes = (['equivalent', 'unrealistic'] as const).flatMap((verdict) => Array.from({ length: 5 }, (_, index) => ({
      ...base, verdict, key: `${verdict}-${String(index)}`, label: `Reason ${String(index)}`,
      reviewerReason: `${'Long '.repeat(30)}sentence. Both dates are the same. This should not show.`, reason: '',
    })));
    const html = renderPage(facts);
    for (const group of [region(html, `${harmlessList}5 harmless changes</summary>`, '</section>'), region(html, '<th scope="row">Left alone</th>', '</td>')]) {
      expect(group.split('<details>')[0]?.match(/<li>/g)).toHaveLength(3);
      expect(region(group, '<details><summary>and 2 more</summary>', '</details>').match(/<li>/g)).toHaveLength(2);
      expect(group.match(/Both dates are the same\./g)).toHaveLength(5);
      expect(group).not.toContain('Long Long');
      expect(group).not.toContain('This should not show');
    }
  });

  it('lists equivalent and unrealistic survivors once in the Markdown, without changing totals', () => {
    const facts = fixture('rough');
    const base = facts.outcomes.find(({ verdict }) => verdict === 'equivalent');
    if (!base) throw new Error('Missing equivalent outcome fixture');
    facts.outcomes = [
      { ...base, key: 'same', label: 'Same result', verdict: 'equivalent', reason: 'Identical result.', reviewerReason: null, rejections: [] },
      { ...base, key: 'same-too', label: 'Also identical', verdict: 'equivalent', reason: 'No observable change.', reviewerReason: null, rejections: [] },
      { ...base, key: 'contrived', label: 'Contrived case', verdict: 'unrealistic', reason: 'Artificial input.',
        reviewerReason: 'Would not occur in practice.', rejections: [] },
    ];
    facts.counts = { ...facts.counts, judged: 3 };
    const markdown = renderReport(facts);
    const unclosed = region(markdown, '## Couldn’t close', '## What went wrong');
    expect(markdown).toContain('3 survivors judged in total');
    expect(markdown).not.toContain('## Let go');
    expect(unclosed).toContain('- 2 equivalent\n- Same result: Identical result.\n- Also identical: No observable change.');
    expect(unclosed).toContain('- 1 unrealistic\n- Contrived case: Artificial input. — Would not occur in practice.');
    for (const label of ['Same result', 'Also identical', 'Contrived case']) {
      expect(markdown.split(label)).toHaveLength(2);
    }
  });

  it('checks the survivor total before rendering and warns above the masthead', () => {
    const facts = fixture('rough');
    const outcome = facts.outcomes[0];
    if (!outcome) throw new Error('Missing outcome fixture');
    facts.outcomes = [{ ...outcome, verdict: 'approved' }, { ...outcome, key: 'covered', verdict: 'covered' }];
    facts.leftUnfinished = [{ key: 'unfinished', label: 'Example', time: null, reason: 'Budget expired' }];
    facts.waitingReviews = [{ key: 'unfinished', kind: 'claim' }];
    facts.accountIssues = [];
    facts.counts = { ...facts.counts, judged: 2, unfinished: 1 };
    const html = renderPage(facts);
    expect(html).toContain('1 approved + 1 covered + 1 unfinished when the shift ended = 3 survivors (2 judged).');
    expect(html).toContain('1 survivor was unfinished when the shift ended; the next shift picks them up.');
    expect(html).not.toContain('waiting proposal');
    expect(html).not.toContain('Warning:');
    for (const [judged, unfinished] of [[3, 1], [3, 0]] as const) {
      const broken = renderPage({ ...facts, counts: { ...facts.counts, judged, unfinished } });
      expect(broken).toContain(`<body><main>\n<p>Warning: The survivor groups add up to 3 (2 judged and 1 unfinished), but the recorded total is ${String(judged + unfinished)} (${String(judged)} judged and ${String(unfinished)} unfinished).</p>\n<header>`);
    }
  });

  it('keeps twelve distinct, factual notices compact and hides empty sections', () => {
    const facts = fixture('good');
    const html = renderPage(facts);
    const notices = region(html, '<h2>Deaths</h2>', '</section>');
    const sentences = [...notices.matchAll(/<p class="mutation">(.*?)<\/p>/gs)].map((match) => match[1]);
    expect(sentences).toHaveLength(12);
    expect(sentences.join('')).not.toContain('`');
    const cards = [...notices.matchAll(/<article class="notice">(.*?)<\/article>/gs)].map((match) => match[1]);
    expect(new Set(cards).size).toBe(12);
    expect(notices.split('<details>')[0]?.match(/class="notice"/g)).toHaveLength(3);
    expect(region(notices, '<details><summary>and 9 more</summary>', '</details>').match(/class="notice"/g)).toHaveLength(9);
    expect(html).toContain('<a href="#new-tests">Review 11 PRs</a>: 66 lines total, tests only — about 7 minutes.');
    expect(html).toContain('Night Edition · IST · ₹0');
    expect(html).toContain('<time datetime="2026-01-01">Friday, 2 January 2026</time><span>date-fns</span><span>00:30–01:30</span>');
    expect(html).toContain("A mutant is a small deliberate bug. A survivor is one your tests didn't notice.");
    expect(html).toContain('60% → 80%');
    expect(html).toContain('12 files touched');
    expect(notices).toContain('This line has been here since 2019. In lieu of flowers, review');
    expect(notices).toMatch(/^<p>Until tonight, no test would notice if any of these lines broke\.<\/p><div class="notices">/);
    expect(html.match(/Until tonight, no test would notice/g)).toHaveLength(1);
    expect(noticeLines(notices)).toEqual(expect.arrayContaining([
      '32 │ if ((years + year) !== 0) {', '75 │ while (day &lt;= end) {', '51 │ if (diff === 0) return 0;',
      '62 │ return constructFrom(options?.in || date, NaN);',
    ]));
    expect(notices).toContain('Caught by a test whose name was not recorded.');
    expect(notices).toContain('Caught by the test “Returns 0 for equal dates”.');
    expect(notices).toContain('Caught by the test “Invalid dates and their reference date type”.');
    expect(html).not.toContain('got away.');
    expect(html).toContain('Best single test</th><td>2 mutants killed by one test in add, <a href="https://example.test/pull/1">PR #1</a>.');
    const proofStart = '<details><summary>Proof for every notice</summary>';
    const proof = region(notices, proofStart, '</details>');
    expect(proof.match(/<li>/g)).toHaveLength(12);
    expect(notices).toMatch(/<\/ul><\/details>$/);
    const withNext = region(renderPage({ ...facts, counts: { ...facts.counts, neverReached: 1 } }), '<h2>Deaths</h2>', '</section>');
    expect(withNext).toMatch(/<summary>and 9 more<\/summary>.*<\/div><\/details><details><summary>Proof for every notice<\/summary><ul>.*<\/ul><\/details><p class="next">/s);
    expect(proof).toContain('SonarQube passed on <code>4f2a91c</code>');
    expect(proof).toContain('Receipt <code title="6130779f09f230caf8b64da9c209eb6cc02c0b94ee57fd875a0d3e80956f3427">6130779f09f2</code>');
    expect(notices.split(proofStart)[0]).not.toMatch(/4f2a91c|6130779f09f2/);
    expect(html).toContain('Per survivor: writer 1.4 min, verifier 2.0 min, reviewer 0.7 min; shipping 5.1 min per PR.');
    expect(html).toContain(`Latest hash: <code title="${facts.ledger.latestHash ?? ''}">3f5c6a13ad1a</code>`);
    expect(html).not.toContain('<h2>What went wrong</h2>');
    expect(html).not.toMatch(/Short waits|Long wait|The crew had to wait|gradient|box-shadow|@import|<script|<img/i);
    const md = renderReport(facts);
    expect(md).toContain('not settled (older run)');
    expect(md).not.toContain('Known bug, reported upstream');
    expect(md).toContain('The mocked value cannot come from a real date.');
    expect(md).toContain('add: 2 mutants, opened 01:16; added tests: 1, added lines: 6.');
  });

  it('uses the recorded local time for the afternoon run and for the night threshold', () => {
    const facts = fixture('good');
    const report = (start: string, end: string, timeZone: string) => renderPage({ ...facts, timeZone,
      shift: { ...facts.shift, start: Date.parse(start) }, finished: Date.parse(end) });
    const afternoon = report('2026-12-20T14:47:25+05:30', '2026-12-20T21:20:08+05:30', 'Asia/Calcutta');
    expect(afternoon).toContain('Day Edition · IST');
    expect(afternoon).toContain('14:47–21:20');
    expect(afternoon).toContain('Before this shift, no test would notice if any of these lines broke.');
    expect(afternoon).not.toMatch(/Night Edition|Until tonight|Scorecard of the night|The next night/);

    const tied = report('2026-12-20T19:00:00Z', '2026-12-20T21:00:00Z', 'UTC');
    expect(tied).toContain('Day Edition · UTC');
    const overnight = report('2026-12-20T19:00:00Z', '2026-12-21T06:30:00Z', 'UTC');
    expect(overnight).toContain('Night Edition · UTC');
    expect(overnight).toContain('19:00–06:30');
    expect(overnight).toContain('Until tonight');

    const springForward = report('2026-03-08T06:00:00Z', '2026-03-08T14:30:00Z', 'America/New_York');
    expect(springForward).toContain('Day Edition · America/New_York');
    expect(springForward).toContain('01:00–10:30');
  });

  it('keeps prose, labels and code at 16px or more and wraps long lines', () => {
    const html = renderPage(fixture('good'));
    const css = region(html, '<style>', '</style>');
    const root = Number(/:root\{[^}]*font-size:([\d.]+)px/.exec(css)?.[1]);
    const body = Number(/\bbody\{[^}]*font:([\d.]+)rem\//.exec(css)?.[1]);
    expect(root * body).toBeGreaterThanOrEqual(16);
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
    const sizes = new Map<string, number>();
    for (const [, selectors = '', declarations = ''] of rules) {
      const size = /(?:^|;)font-size:(?:clamp\()?([\d.]+)(rem|px)/.exec(declarations);
      if (!size) continue;
      for (const selector of selectors.trim().split(',')) {
        const px = Number(size[1]) * (size[2] === 'rem' ? root : 1);
        expect(px, selector).toBeGreaterThanOrEqual(16);
        sizes.set(selector, px);
      }
    }
    for (const prose of ['.edition', '.glossary', '.next', '.action-notes small', '.notice .proof', 'footer']) {
      expect(sizes.get(prose), prose).toBeGreaterThanOrEqual(16);
    }
    expect(sizes.get('.numbers dt')).toBeGreaterThanOrEqual(16);
    expect(sizes.get('code')).toBeGreaterThanOrEqual(16);
    expect(css).toContain('.notice-source{white-space:pre-wrap;overflow-wrap:normal}');
    expect(css).toContain('.notice-piece{display:inline-block;max-inline-size:100%;vertical-align:top;overflow-wrap:anywhere}');
    expect(css).toContain('.notice .operator-change{margin-top:.3rem;font-size:1.35em;font-weight:bold}');
    expect(css).toContain('.operator-change code{font-size:inherit}');
    expect(css).toContain('.story p{orphans:2;widows:2}');
    expect(css).toContain('pre{max-inline-size:100%;white-space:pre-wrap;overflow-wrap:anywhere;overflow-x:auto}');
    expect(css.match(/\bbody\{/g)).toHaveLength(1);
    expect(html).toContain('width=device-width, initial-scale=1');
    expect(css).toContain('overflow-wrap:anywhere');
    expect(css).toContain('.numbers{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))');
    expect(css).toContain('@media(max-width: 40rem)');
    expect(css).toContain("grid-template-columns:minmax(0,1fr);grid-template-areas:'story' 'desk' 'numbers' 'deaths'");
    expect(css).toContain('main{max-width:80rem;margin-inline:auto');
    expect(css).toContain('font-variant-numeric:lining-nums');
    expect(css).toContain('"Times New Roman",Times,"Liberation Serif",serif');
    expect(css).not.toContain('Georgia');
    expect(css).toContain('@media print');
    expect(css).toContain('break-inside:avoid');
    for (const [, width, unit] of css.matchAll(/(?:\{|;)(?:min-)?(?:width|inline-size):([\d.]+)(px|rem)\b/g)) {
      expect(Number(width) * (unit === 'rem' ? root : 1)).toBeLessThanOrEqual(390);
    }
    const lead = region(html, '<div class="front">', '<section class="deaths">');
    expect(lead).toContain('class="numbers"');
    expect(lead.indexOf('<h1>')).toBeLessThan(lead.indexOf('<h2>Needs you'));
    expect(lead.indexOf('<h2>Needs you')).toBeLessThan(lead.indexOf('class="numbers"'));
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(lead).toContain('<h2>Needs you</h2>');
    expect(lead).not.toContain('<h2>Scorecard');
    expect(html.indexOf('<h2>Needs you')).toBeLessThan(html.indexOf('<h2>Scorecard'));
    const pulls = region(lead, 'aria-label="Pull requests">', '</ul>');
    expect(pulls.match(/<li>/g)).toHaveLength(8);
    expect(lead).toContain('<details><summary>and 3 more PRs</summary>');
  });

  it('shows a measured, unchanged baseline and an actionable sign-in on a bad night', () => {
    const html = renderPage(fixture('bad'));
    expect(html).toContain('<h1>Sign-in needed. No pull requests opened.</h1>');
    expect(html).toContain('<h2>Needs you</h2><ol><li>Sign in to Claude: run <code>claude auth login</code> — about 1 minute.</li>');
    expect(html).toContain('<small>Signed out since 00:42;');
    expect(html).toContain('1 tested survivor is waiting for review');
    expect(html).toContain('70% · unchanged (nothing shipped)');
    expect(html).toContain('<dt>Never reached</dt><dd>2</dd>');
    expect(html).toContain('<th scope="row">Unfinished</th><td>1 survivor unfinished when the shift ended (not included in the judged total).');
    expect(html).toContain('2 survivors never reached and 1 unfinished. The next night starts with <code>src/add/index.ts</code>, ranked by Git churn and mutation kind.');
    expect(html).toContain('<p class="standfirst">The crew waited at the gate all night. You have the key. 2 were never reached.</p>');
    expect(html).toContain('SonarQube ranking was off: No SonarQube project configured; survivors were ranked by Git churn and mutation kind.');
    expect(html).not.toMatch(/<h2>(Deaths|Harmless)|Review \d+ PR|Average time|not measured|Best single test/);
    expect(html.match(/claude auth login/g)).toHaveLength(1);
  });

  it('shows a redacted ChatGPT sign-out on the bad-night fixture', () => {
    const bad = fixture('bad');
    const [account] = bad.accountIssues;
    const fix = humanFix(chatgptSignOut);
    if (!account || !fix) throw new Error('Missing ChatGPT sign-in fixture');
    const html = renderPage({ ...bad, accountIssues: [{ ...account, ...fix, account: 'chatgpt' }], pauses: [],
      incidents: [{ time: bad.finished, text: chatgptSignOut }] });
    expect(html).toContain('<li>Sign in to ChatGPT: run <code>tirion auth login chatgpt</code> — about 1 minute.</li>');
    expect(html).toContain('<small>Signed out since 00:42; 1 tested survivor is waiting for review.');
    expect(html).toContain('No ChatGPT sign-in at &lt;sign-in file&gt; · sign in again');
    expect(html).not.toMatch(/TIRION_CREDENTIAL|Long wait|The crew had to wait|claude auth login/);
  });

  it('groups older claims in Needs you without presenting their examples as proof', () => {
    const facts = fixture('rough');
    const outcome = facts.outcomes.find(({ verdict }) => verdict === 'possible-bug');
    if (!outcome) throw new Error('Missing possible-bug fixture');
    const blankLines = '\n'.repeat(100_000);
    facts.outcomes = [{ ...outcome, reason: `The date${blankLines}changes` },
      { ...outcome, reason: 'The offset changes\n\n  ```js\nexampleCode()\n```' }];
    const html = renderPage(facts);
    const needs = region(html, '<aside class="needs">', '</aside>');
    expect(needs).toContain('<li><a href="#possible-bugs">Check 2 possible bugs</a> — about 20 minutes.</li>');
    const briefs = region(html, '<section id="possible-bugs">', '</section>');
    expect(briefs).toContain('<a href="#older-claim-0">Archived claim</a> (no run receipt).');
    expect(briefs).not.toContain('exampleCode()');
    expect(html).toContain('id="older-claim-0"');
    expect(region(html, '<summary>Other bug claims</summary>', '</details>').match(/not settled \(older run\)/g)).toHaveLength(2);
  });

  it('preserves unrelated pause text and removes the Claude login instruction', () => {
    const facts = fixture('rough');
    const start = facts.shift.start;
    const padding = ' '.repeat(100_000);
    const reason = `Provider${padding}unavailable`;
    const failure = { role: 'writer' as const, start, step: 0, until: start, end: null };
    facts.pauses = [{ start, end: null, lengthMs: null, failures: [
      { ...failure, reason: `${reason}.` },
      { ...failure, reason: "Claude Code isn't signed in · sign in with `claude auth login`." },
    ] }];
    const text = problems(facts).find((line) => line.includes('the writer could not run'));
    expect(text).toContain(`the writer could not run: ${reason}; Claude Code isn't signed in (2 tries).`);
  });

  it('leaves long unfinished rejection details alone and explains complete details', () => {
    const facts = fixture('rough');
    const unfinished = 'Exact mutant at unknown; '.repeat(4_000);
    const outcome = facts.outcomes[0];
    if (!outcome) throw new Error('Missing outcome fixture');
    facts.outcomes = [{ ...outcome, rejections: [`${unfinished}\nExact mutant at 3:4 was Survived.`] }];
    expect(problems(facts).some((line) => line.endsWith(`${unfinished}\nThe new test passed but did not catch the change.`))).toBe(true);
  });

  it('orders account, push, gate, review and bug actions and keeps the recorded details', () => {
    const rough = fixture('rough');
    const known = rough.outcomes.find(({ verdict }) => verdict === 'possible-bug');
    if (!known) throw new Error('Missing upstream bug fixture');
    const sha = 'a'.repeat(40);
    const html = renderPage({ ...rough, accountIssues: fixture('bad').accountIssues, pushRemote: 'https://github.com/example/date-fns.git',
      shipping: rough.shipping.map((item) => item.pushError ? { ...item, sha } : item),
      outcomes: [...rough.outcomes, { ...known, verdict: 'needs-maintainer', reason: 'The docs and tests do not specify the result type', key: 'src/add/index.ts:1:1:claim' }] });
    const needs = region(html, '<aside class="needs">', '</aside>');
    const actions = ['Sign in to Claude:', 'Push failed for subDays', 'SonarQube failed for sub', 'Review 2 PRs</a>:', 'Check 2 possible bugs'];
    const positions = actions.map((text) => needs.indexOf(text));
    expect(positions[0]).toBeGreaterThan(-1);
    expect(positions.every((position, index) => index === 0 || position > (positions[index - 1] ?? -1))).toBe(true);
    expect(needs).toContain(`<code>git push -- https://github.com/example/date-fns.git ${sha}:refs/heads/graveyard-shift/2026-01-02/subDays</code> from the shipping checkout`);
    expect(needs).toContain('check <a href="https://example.test/pull/2">PR #2</a> and <a href="https://sonarcloud.io/dashboard?id=fixture&amp;pullRequest=2">SonarQube</a> — about 2 minutes.</li>');
    expect(needs).toContain('<small>The crew tried one repair; the gate still fails.');
    expect(needs).toContain('new_coverage: 72% (threshold 80%).');
    const briefs = region(html, '<section id="possible-bugs">', '</section>');
    expect(briefs).toContain('Needs a maintainer');
    expect(region(html, '<summary>Other bug claims</summary>', '</details>')).toContain('The docs and tests do not specify the result type.');
    expect(needs).not.toContain('https://github.com/date-fns/date-fns/pull/4349');
    expect(needs).toContain('<a href="#new-tests">Review 2 PRs</a>: 16 lines total, tests only — about 2 minutes.');
    expect(region(needs, 'aria-label="Pull requests">', '</ul>')).not.toContain('pull/2');
    expect(html).toContain('3 killed, 2 not killed, in 9.0 hours');
    const decisions = region(html, '</tbody></table><details><summary>2 reviewer rejections across proposal attempts (tests or claims)</summary>', '</details>');
    expect(decisions.match(/<li>/g)).toHaveLength(2);
    expect(html).toContain('ranked by SonarQube and Git churn');
    expect(html).toContain('Long wait 04:30–08:30</th><td>The reviewer could not run for 4 hours (provider unavailable).');
    expect(html).toContain('Short waits: 2 (00:50–01:05, 03:10–03:14)</th><td>Short provider or network pauses; the crew carried on.');
    const wrong = region(html, '<h2>What went wrong</h2>', '</section>');
    expect(wrong).not.toMatch(/Short waits|Long wait|The crew had to wait/);
    expect(wrong).toContain('00:50 to 01:05 (15 min): Internet connection lost.');
    expect(wrong).toContain('04:30 to 08:30 (4 hours):');
    expect(wrong).toContain('Restarted at 03:48 after the process was stopped; 21 finished steps kept, nothing redone among those steps.');
    expect(wrong).toContain('Skipped sub after a permission stop in reviewer.');
    expect(wrong).toContain('Retried sub after the permission stop.');
    expect(wrong).not.toContain('09:10 — set line 1');
    expect(wrong).not.toContain('The deadline arrived before verification finished.');
    expect(needs).toContain('1 survivor was unfinished when the shift ended; the next shift picks them up.');
    expect(html.match(/>Night log<\/a>/g)).toHaveLength(1);
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    const harmless = region(html, '<h2>Harmless (the change makes no difference)</h2>', '</section>');
    expect(harmless).toContain('getDay line 2: Both expressions return the same day.');
    expect(decisions).toContain('isAfter line 3: The assertion checks the mock rather than the real return value.');
    expect(wrong).not.toContain('The assertion checks the mock');
    expect(wrong).toContain('GitHub refused the push: the token lacks write access.');
    expect(wrong).toContain('SonarQube quality gate failed: new_coverage: 72% (threshold 80%).');
    expect(html).not.toContain('The new test passed without noticing the mutation.');
    expect(html.match(/The assertion checks the mock/g)).toHaveLength(1);
    expect(html).toContain('It cannot support the claim.');
  });

  it.each([
    ['failed', 'failed, see Needs you'],
    ['no-verdict', 'no verdict'],
    ['not-run', 'not run'],
    ['passed', 'passed'],
  ] as const)('shows a %s SonarQube gate on the sub notice', (gate, label) => {
    const facts = fixture('rough');
    if (gate !== 'failed') facts.shipping = facts.shipping.map((item) => item.pr.number === 2 ? { ...item, gate, sha: null } : item);
    const notices = region(renderPage(facts), '<h2>Deaths</h2>', '</section>');
    const sub = region(notices, '<h3>sub</h3>', '</article>');
    expect(sub).toContain(`<a href="https://example.test/pull/2">PR #2</a>${gate === 'passed' ? '' : ` · SonarQube ${label}`}</p>`);
    expect(region(notices, '<details><summary>Proof for every notice</summary>', '</details>')).toContain(`sub (PR #2) · SonarQube ${gate === 'failed' ? 'failed' : label}`);
  });

  it('puts incomplete deliveries and waiting reviews in Needs you without overstating the work shipped', () => {
    const facts = fixture('rough');
    const [first, second] = facts.shipping;
    if (!first || !second) throw new Error('Missing shipment fixtures');
    const local = { ...first, head: '', gate: 'not-run' as const, pr: { number: null, url: 'file:///local' } };
    const unknownLines = { ...first };
    delete unknownLines.detail;
    const html = renderPage({ ...facts, shipping: [local, { ...second, pending: true, gate: 'no-verdict', error: 'Result missing' }, unknownLines],
    failedShipments: [{ ...first, pr: null, survivors: [], error: 'Checkout failed' }, { ...first, pr: null, head: 'other', survivors: [], dropped: [{ key: 'x', reason: 'diff: changed source' }] }],
    pushFailures: [{ file: first.file, head: first.head, reason: 'Not allowed' }, { file: 'src/else/index.ts', head: '', reason: 'No branch' }],
    waitingReviews: [{ key: 'waiting', kind: 'claim' }], accountIssues: [], next: null });
    const needs = region(html, '<aside class="needs">', '</aside>');
    expect(needs).toContain('Open <a href="file:///local">Local PR for add</a> and check its branch');
    expect(needs).toContain('Push failed for else — about 1 minute.');
    expect(needs).toContain('rerun shipping (the saved report cannot reconstruct the push command).');
    expect(needs).not.toContain('Checkout failed');
    expect(needs).not.toContain('diff: changed source');
    expect(needs).toContain('Shipment record is incomplete; Result missing.');
    expect(needs).toContain('<a href="#new-tests">Review 1 PR</a>: line count not recorded, tests only — about 1 minute.');
    expect(needs).not.toContain('waiting proposal');
    expect(needs).not.toContain('minimum');
    expect(html).not.toContain('Next night starts with');
  });

  it.each([
    [0, 20_000, '00:35, under a minute'],
    [50_000, 20_000, '00:35, under a minute'],
    [0, 60_000, '00:35–00:36'],
  ] as const)('labels a short wait starting %i ms into the minute and lasting %i ms as %s', (offset, lengthMs, label) => {
    const facts = fixture('good');
    const start = facts.shift.start + 5 * 60_000 + offset;
    const html = renderPage({ ...facts, pauses: [{ start, end: start + lengthMs, lengthMs, failures: [] }] });
    expect(html).toContain(`Short waits: 1 (${label})</th>`);
  });

  it('uses the not-killed count in the standfirst alongside sign-ins or long waits', () => {
    const withoutUnreached = (facts: Facts) => ({ ...facts, counts: { ...facts.counts, neverReached: 0 } });
    const bad = withoutUnreached(fixture('bad'));
    const good = fixture('good');
    const rough = withoutUnreached(fixture('rough'));
    const [issue] = bad.accountIssues;
    if (!issue) throw new Error('Missing signed-out fixture');
    expect(standfirst(bad)).toBe('The crew waited at the gate all night. You have the key.');
    expect(standfirst({ ...bad, accountIssues: [{ ...issue, reviews: [], writer: false }] })).toBe('');
    expect(standfirst({ ...bad, accountIssues: [{ ...issue, end: bad.finished }] })).toBe('');
    expect(standfirst(rough)).toBe('The crew had to wait for 4 hours. It still buried 3. 2 got away.');
    expect(standfirst({ ...rough, accountIssues: [issue] })).toBe(`${standfirst(bad)} 2 got away.`);
    expect(standfirst({ ...rough, pauses: [], counts: { ...rough.counts, killed: 0 } })).toBe('2 got away.');
    expect(standfirst({ ...rough, counts: { ...rough.counts, killed: 0 } })).toBe('2 got away.');
    const start = rough.shift.start;
    const pause = (lengthMs: number) => ({ start, end: start + lengthMs, lengthMs, failures: [] });
    const clean = { ...rough, outcomes: [], failedShipments: [] };
    const twoHours = 7_200_000;
    expect(standfirst({ ...clean, pauses: [pause(twoHours - 1)] })).toBe('');
    expect(standfirst({ ...clean, pauses: [pause(twoHours)] })).toBe('The crew had to wait for 2 hours. It still buried 3.');
    expect(standfirst(good)).toBe('');
    const survivingOutcomes = Array.from({ length: 10 }, (_, index) => ({ key: String(index), label: String(index), verdict: 'stubborn' as const,
      reason: 'Survived verification.', reviewerReason: null, approvedTests: null, time: start, rejections: [] }));
    expect(standfirst({ ...clean, pauses: [], outcomes: survivingOutcomes.slice(1) })).toBe('9 got away.');
    expect(standfirst({ ...clean, pauses: [], outcomes: survivingOutcomes })).toBe('10 got away.');
    expect(standfirst({ ...clean, pauses: [], shipping: [], outcomes: survivingOutcomes.slice(0, 1) })).toBe('One got away.');
    expect(standfirst({ ...clean, outcomes: survivingOutcomes })).toBe('The crew had to wait for 4 hours. It still buried 3. 10 got away.');
    expect(renderPage({ ...rough, pauses: [] })).toContain('<p class="standfirst">2 got away.</p>');
    expect(renderPage({ ...bad, shift: { ...bad.shift, rehearsal: true } })).not.toContain('SonarQube ranking was off');
  });

  it('shows the number never reached even when none got away', () => {
    const rough = fixture('rough');
    const bad = fixture('bad');
    expect(standfirst(rough)).toBe('The crew had to wait for 4 hours. It still buried 3. 2 got away, and 2 were never reached.');
    expect(renderPage({ ...rough, pauses: [], counts: { ...rough.counts, neverReached: 196 } }))
      .toContain('<p class="standfirst">2 got away, and 196 were never reached.</p>');
    expect(standfirst({ ...bad, accountIssues: [], counts: { ...bad.counts, neverReached: 196 } })).toBe('196 were never reached.');
    expect(standfirst({ ...bad, accountIssues: [], counts: { ...bad.counts, neverReached: 1 } })).toBe('1 was never reached.');
  });

  it('chooses an individual test, not a PR total, with ties broken by shipment time', () => {
    const facts = fixture('good');
    const [first, second, third] = facts.shipping;
    if (!first?.detail || !second?.detail || !third?.detail) throw new Error('Missing shipment details');
    const shipping = [
      { ...first, detail: { ...first.detail, shippedAt: 200, tests: [{ survivors: first.survivors }] } },
      { ...second, detail: { ...second.detail, shippedAt: 100, tests: [{ survivors: second.survivors }] } },
      { ...third, survivors: ['a', 'b', 'c'], detail: { ...third.detail, shippedAt: 50, addedTests: 3,
        tests: ['a', 'b', 'c'].map((key) => ({ survivors: [key] })) } },
    ];
    const html = renderPage({ ...facts, shipping });
    expect(html).toContain('Best single test</th><td>2 mutants killed by one test in compareAsc, <a href="https://example.test/pull/2">PR #2</a>.');
    const unknown = { ...third, survivors: ['a', 'b', 'c'], detail: { ...third.detail, addedTests: 3 } };
    expect(renderPage({ ...facts, shipping: [second, unknown] })).not.toContain('Best single test');
    expect(renderPage({ ...facts, shipping: shipping.slice(2) })).not.toContain('Best single test');
  });

  it('labels a long network interruption and reports an open provider pause from the recorded timestamps', () => {
    const facts = fixture('bad');
    const start = facts.shift.start;
    const html = renderPage({ ...facts, accountIssues: [], waits: [{ start, end: start + 31 * 60_000, lengthMs: 31 * 60_000,
      phase: 'network', reason: 'Offline.' }], pauses: [{ start: start + 20 * 60_000, end: null, lengthMs: null, failures: [] }],
    nightLogName: '..', measurement: { ...facts.measurement, error: 'Scout did not finish.' } });
    expect(html).toContain('Long wait 00:30–01:01</th><td>The crew could not run for 31 minutes (network unavailable).');
    expect(html).toContain('Long wait 00:50–01:30</th><td>The crew could not run for 40 minutes (provider unavailable).');
    expect(html).toContain('00:50 to still open: the provider was unavailable (0 tries).');
    expect(html).toContain('Scout did not finish.');
    expect(html).not.toContain('Night log</a>');
  });

  it('counts rejected review attempts, including claims, without counting verifier failures', () => {
    const facts = fixture('rough');
    const outcome = facts.outcomes[0];
    if (!outcome) throw new Error('Missing outcome fixture');
    facts.outcomes = [
      { ...outcome, verdict: 'unrealistic', reviewRejections: ['Test reason.'],
        rejections: ['Attempt 1: Reviewer rejected: Test reason.'] },
      { ...outcome, key: 'claims', verdict: 'disputed', reviewRejections: [], rejections: [
        'Attempt 1: writer: Writer step failed.',
        'Attempt 2: Reviewer rejected: Claim reason one.',
        'Attempt 3: Reviewer rejected: Claim reason two.',
      ] },
    ];
    const html = renderPage(facts);
    const wrong = region(html, '<h2>What went wrong</h2>', '</section>');
    const decisions = region(html, '</tbody></table><details><summary>3 reviewer rejections across proposal attempts (tests or claims)</summary>', '</details>');
    expect(wrong).toContain('Writer step failed.');
    expect(wrong).not.toContain('Claim reason');
    expect(decisions.match(/<li>/g)).toHaveLength(3);
    expect(decisions).not.toContain('Writer step failed.');
    const markdown = renderReport(facts);
    expect(markdown).toContain('<details><summary>3 reviewer rejections across proposal attempts (tests or claims)</summary>');
    expect(region(markdown, '## What went wrong', '## Time and proof')).not.toContain('Claim reason');
  });

  it.each(['night deadline reached', 'The deadline arrived before verification finished.'])(
    'counts unfinished survivors without treating a normal deadline as a failure (%s)', (reason) => {
      const facts = fixture('good');
      facts.leftUnfinished = [{ key: 'deadline', label: 'Late survivor', time: null, reason }];
      facts.counts = { ...facts.counts, unfinished: 1 };
      const markdown = renderReport(facts);
      const html = renderPage(facts);
      const nextShift = '1 survivor was unfinished when the shift ended; the next shift picks them up.';
      expect(region(markdown, '## Needs you', '## Holes closed')).toContain(nextShift);
      expect(region(html, '<aside class="needs">', '</aside>')).toContain(nextShift);
      expect(region(markdown, '## What went wrong', '## Time and proof').trim()).toBe('Nothing went wrong.');
      const wrong = region(html, '<h2>What went wrong</h2>', '</section>');
      expect(wrong).toBe('<ul><li>1 survivor was unfinished when the shift ended.</li></ul>');
      expect(wrong).not.toContain(reason);
    });

  it('still reports real failures, including a reviewer outage at the deadline', () => {
    const facts = fixture('good');
    const failures = ['Scout stopped: checkout failed', 'writer: call stopped on permissions', 'Restarted after a crash'];
    facts.incidents = failures.map((text) => ({ time: facts.shift.start, text }));
    facts.pushFailures = [{ file: 'src/add/index.ts', head: 'tests-add', reason: 'Remote push refused' }];
    facts.leftUnfinished = [{ key: 'outage', label: 'Blocked survivor', time: null, reason: 'Reviewer still unavailable at the deadline: HTTP 503' }];
    const markdown = region(renderReport(facts), '## What went wrong', '## Time and proof');
    const html = region(renderPage(facts), '<h2>What went wrong</h2>', '</section>');
    for (const message of [...failures.slice(0, 2), 'after a crash', 'Remote push refused', 'Reviewer still unavailable at the deadline: HTTP 503']) {
      expect(markdown).toContain(message);
      expect(html).toContain(message);
    }
  });

  it('describes model token counts in plain words without dropping partial or zero counts', () => {
    const facts = fixture('good');
    facts.models = [
      { name: 'writer/model', calls: 9, elapsedMs: 11 * 60_000, tokens: {
        input_tokens: 803193, cached_input_tokens: 666229, output_tokens: 11585,
        reasoning_output_tokens: 4515, cache_write_input_tokens: 0, cache_write_1h_input_tokens: 1234,
      } },
      { name: 'reviewer/model', calls: 1, elapsedMs: 60_000, tokens: { cached_input_tokens: 1250, output_tokens: 0 } },
      { name: 'health/model', calls: 1, elapsedMs: 60_000, tokens: {} },
    ];
    const proof = region(renderReport(facts), '## Time and proof', 'Ledger before the report receipt');
    expect(proof).toContain('writer/model: 9 calls, 11 min, 803,193 input tokens (666,229 cached), 11,585 output tokens, 4,515 reasoning output tokens, 0 cache write input tokens, 1,234 cache write 1h input tokens.');
    expect(proof).toContain('reviewer/model: 1 call, 1 min, 1,250 cached input tokens, 0 output tokens.');
    expect(proof).toContain('health/model: 1 call, 1 min, no reported token counts.');
    expect(proof).not.toContain('_tokens');
    expect(renderPage(facts)).not.toContain('_tokens');
  });

  it('reports no incidents when reviewer rejections were the only setbacks', () => {
    const facts = fixture('good');
    const outcome = facts.outcomes[0];
    if (!outcome) throw new Error('Missing outcome fixture');
    facts.outcomes = [{ ...outcome, rejections: ['Attempt 1: Reviewer rejected: Not a realistic test.'] }];
    facts.incidents = [{ time: facts.shift.start, text: 'Rehearsal — not an official run.' }];
    const html = renderPage(facts);
    expect(html).not.toContain('<h2>What went wrong</h2>');
    expect(region(html, '</tbody></table><details><summary>1 reviewer rejection across proposal attempts (tests or claims)</summary>', '</details>')).toContain('Not a realistic test.');
  });

  it('includes every reviewer rejection in one collapsed list', () => {
    const facts = fixture('rough');
    const stubborn = facts.outcomes.find(({ verdict }) => verdict === 'stubborn');
    const rejected = facts.outcomes.find(({ verdict }) => verdict === 'rejected-by-reviewer');
    if (!rejected || !stubborn) throw new Error('Missing failed-test fixture');
    const extra = Array.from({ length: 9 }, (_, i) => ({ ...stubborn, key: `extra-${String(i)}`,
      reviewRejections: i < 5 ? [`Rejected reason ${String(i)}`] : [] }));
    const html = renderPage({ ...facts, pauses: [], outcomes: [...facts.outcomes, ...extra] });
    expect(html).toContain('3 killed, 11 not killed, in 9.0 hours');
    expect(html).toContain('11 survivors tried but not killed');
    const decisions = region(html, '</tbody></table><details><summary>7 reviewer rejections across proposal attempts (tests or claims)</summary>', '</details>');
    expect(decisions.match(/<li>/g)).toHaveLength(7);
    expect(html).toContain('<p class="standfirst">11 got away, and 2 were never reached.</p>');
    const wrong = region(html, '<h2>What went wrong</h2>', '</section>');
    expect(wrong.split('<details>')[0]?.match(/<li>/g)).toHaveLength(4);
    expect(wrong).toContain('<details><summary>and ');
    expect(wrong).not.toContain('The new test passed without noticing the mutation.');
  });

  it('falls back to quoting a long test title with more than one sentence', () => {
    const words = 'case '.repeat(20_000).trimEnd();
    const title = `Should accept \t${words}. Check the result.`;
    const hole = { key: 'change', label: 'change', original: 'return true;', mutation: 'return false;', testTitle: title };
    expect(mutationSentence(hole, 'example')).toBe(`Caught by the test “Should accept ${words}. Check the result.”.`);
  });

  it('does not guess what a user would see from a source excerpt', () => {
    const receiver = 'a.'.repeat(50_000) + 'b';
    const hole = { key: 'change', label: 'change', original: `return ${receiver};`, mutation: 'return false;' };
    const fallback = 'A shipped test catches this change in example; the test name was not recorded.';
    expect(mutationSentence(hole, 'example')).toBe(fallback);
    expect(mutationSentence({ ...hole, original: 'return $a?.b;', mutation: 'return $a.b;' }, 'example')).toBe(fallback);
  });

  it('uses a test title for literal and call changes, and does not invent missing titles', () => {
    const text = (original: string, mutation: string, testTitle?: string) =>
      mutationSentence({ key: 'change', label: 'change', original, mutation, ...(testTitle ? { testTitle } : {}) }, 'example');
    expect(text('return true;', 'return false;', 'Should Accept Invalid Dates')).toBe('Caught by the test “Should Accept Invalid Dates”.');
    expect(text('return "hi";', 'return "";', 'Greeting with no name')).toBe('Caught by the test “Greeting with no name”.');
    expect(text('return a();', 'return;', 'Keep the supplied default')).toBe('Caught by the test “Keep the supplied default”.');
    expect(text('return a();', 'return b();')).toBe('A shipped test catches this change in example; the test name was not recorded.');
    expect(text('if (isNaN(amount)) return constructFrom(date, NaN);', 'return new Date(NaN);', 'preserves the date extension when the amount is NaN'))
      .toBe('With this change in example, an invalid amount would no longer return an invalid date of the requested date type.');
  });

  it.each(['true', 'false'])('uses the shipped test instead of describing a condition forced to %s', (replacement) => {
    const hole = { key: 'changed', label: 'changed', original: 'if (ready) start();', mutation: `if (${replacement}) start();`, mutator: 'ConditionalExpression' };
    expect(mutationSentence(hole, 'example')).not.toContain('condition');
    expect(mutationSentence({ ...hole, testTitle: 'Starts only after the library is ready' }, 'example'))
      .toBe('Caught by the test “Starts only after the library is ready”.');
  });

  it('mentions the oldest dated line once even when two notices share that year', () => {
    const facts = fixture('good');
    facts.holes = facts.holes.map((hole, index) => ({ ...hole, year: index === 0 ? 2024 : 2014 }));
    const notices = region(renderPage(facts), '<h2>Deaths</h2>', '</section>');
    expect(notices.match(/This line has been here since/g)).toHaveLength(1);
    expect(region(notices, '<h3>compare<wbr>Asc</h3>', '</article>')).toContain('This line has been here since 2014.');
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
      original: '  return <script>code & "test"\n  continuation;', mutation: '  return 0;', replacement: '0', testTitle: '<img src=x onerror=alert(1)>' }, ...holes],
    incidents: [{ time: facts.finished, text: '<script> & "reason"' }] });
    expect(html).toContain('date&lt;&amp;&gt;&quot;&#39;');
    expect(html).toContain('href="./night%20%3C%26%3E%22.log">Night log');
    expect(html).toContain('href="https://example.test/?q=&quot;&amp;v=&lt;x&gt;"');
    expect(html).toContain('&lt;script&gt; &amp; &quot;reason&quot;');
    expect(noticeLines(html)).toContain('62 │ return &lt;script&gt;code &amp; &quot;test&quot;');
    expect(html).toContain('<u>&lt;script&gt;code</u>');
    expect(html).toContain('<p class="mutation">Caught by the test “&lt;img src=x onerror=alert(1)&gt;”.');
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

  it('lists only nonzero verdict rows, counts each judged survivor once and keeps counts on one line', () => {
    const facts = fixture('rough');
    const [outcome] = facts.outcomes;
    if (!outcome) throw new Error('Missing verdict fixture');
    facts.outcomes = [{ ...outcome, verdict: 'approved' },
      ...Array.from({ length: 19 }, (_, i) => ({ ...outcome, key: `covered-${String(i)}`, verdict: 'covered' as const })),
      { ...outcome, key: 'equivalent', verdict: 'equivalent' }, { ...outcome, key: 'covered-0', verdict: 'covered' }];
    facts.counts = { ...facts.counts, judged: 21 };
    const html = renderPage(facts);
    const verdicts = region(html, '<h2>How the 21 were judged</h2><dl class="verdicts">', '</dl>');
    const rows = [...verdicts.matchAll(/<dt>(.*?)<\/dt><dd>(\d+)<\/dd>/g)];
    expect(rows.map(([, label, count]) => [label, count])).toEqual([
      ['new test written', '1'], ['caught by another new test', '19'], ['harmless, no difference', '1'],
    ]);
    const countStyle = region(html, '.verdicts dd{', '}');
    expect(countStyle).toContain('white-space:nowrap');
    expect(countStyle).toContain('flex:none');
    expect(html).toContain('1 approved + 19 covered + 1 equivalent');
    expect(rows.reduce((total, [, , count]) => total + Number(count), 0)).toBe(facts.counts.judged);
    expect(verdicts).not.toContain('unfinished');
    expect(html).toContain('<dt>Survivors judged</dt><dd>21</dd>');
  });

  it('adds word breaks to notice and bug headings without changing the name text', () => {
    const facts = fixture('good');
    const [item, ...rest] = facts.shipping;
    const [outcome] = facts.outcomes;
    if (!item?.detail || !outcome) throw new Error('Missing heading fixtures');
    const name = 'roundToNearestMinutes';
    facts.shipping = [{ ...item, detail: { ...item.detail, function: name } }, ...rest];
    facts.outcomes = [{ ...outcome, key: `src/${name}/index.ts:1`, verdict: 'possible-bug' }];
    const html = renderPage(facts);
    for (const section of [region(html, '<h2>Deaths</h2>', '</section>'), region(html, '<section id="possible-bugs">', '</section>')]) {
      const heading = region(section, '<h3>', '</h3>');
      expect(heading).toBe('round<wbr>To<wbr>Nearest<wbr>Minutes');
      // A wbr is an empty element: it adds neither a space nor a hidden character to the text.
      expect(heading.replaceAll('<wbr>', '')).toBe(name);
    }
  });

  it('renders backticks as safe inline code and Markdown table rows as prose, including in bugs', () => {
    const facts = fixture('rough');
    const base = facts.outcomes[0];
    if (!base) throw new Error('Missing outcome fixture');
    facts.outcomes = [{ ...base, verdict: 'bug', when: 'With `Date` and `<script>&`', promise: '| expected | `Date` |',
      reviewerReason: '| one | `Date` | & |' }];
    facts.incidents = [{ time: 0, text: '| a | `b` | c |' }];
    const html = renderPage(facts);
    const briefs = region(html, '<section id="possible-bugs">', '</section>');
    expect(briefs).toContain('With <code>Date</code> and <code>&lt;script&gt;&amp;</code>.');
    expect(briefs).toContain('one, <code>Date</code>, &amp;.');
    expect(briefs).toContain('The docs&#39; table says: expected, <code>Date</code>.');
    expect(region(html, '<h2>What went wrong</h2>', '</section>')).toContain('a, <code>b</code>, c');
    expect(html.split('</style>')[1]).not.toMatch(/`|\| a \||\| one \||<script>/);
  });

  const withoutStoryBreaks = (html: string) => html.replaceAll('&shy;', '').replaceAll('<wbr>', '');

  it('adds only invisible story breaks, at the listed syllables and function boundaries', () => {
    const words = ['sur&shy;vi&shy;vor', 'sur&shy;vi&shy;vors', 'pro&shy;pos&shy;al', 'pro&shy;pos&shy;als',
      'dif&shy;fer&shy;ent', 're&shy;viewed', 'main&shy;tain&shy;ers', 'con&shy;firmed', 'pos&shy;si&shy;ble',
      'ac&shy;cepted', 're&shy;turned', 'ex&shy;ist&shy;ing', 're&shy;quest', 're&shy;quests'].join(' ');
    const protectedHtml = '276 <code>existing</code> <a href="/requests">requests</a>';
    const previous = `<p>${withoutStoryBreaks(words)} ${protectedHtml} <code>eachDayOfInterval</code> eachDayOfInterval</p>`;
    const decorated = storyTypography(`<p>${withoutStoryBreaks(words)} ${protectedHtml} <code data-story-function>eachDayOfInterval</code> <span data-story-function>eachDayOfInterval</span></p>`);
    expect(decorated).toBe(`<p>${words} ${protectedHtml} <code>each<wbr>Day<wbr>Of<wbr>Interval</code> each<wbr>Day<wbr>Of<wbr>Interval</p>`);
    expect(withoutStoryBreaks(decorated)).toBe(previous);

    const { facts, outcome, time } = momentFixture();
    const html = renderPage({ ...facts, outcomes: [outcome('eachDayOfInterval', 'bug', time)] });
    const story = region(html, '<div class="story">', '</div>');
    expect(story).toContain('for each<wbr>Day<wbr>Of<wbr>Interval.');
    expect(story).toContain('ac&shy;cepted it as a pos&shy;si&shy;ble bug');
    expect(html.replace(story, '')).not.toContain('&shy;');
    expect(html).toMatch(/\.story\{columns:2;[^}]*hyphens:manual;text-align:justify/);
    expect(html).toContain('.story{columns:1;text-align:left;hyphens:manual}');
  });

  it('keeps long opaque runs intact and still formats text around unclosed tags', () => {
    const unclosed = '<a href="#missing">proposal '.repeat(12_000);
    const code = 'accepted survivor\n'.repeat(12_000);
    expect(storyTypography(`<code>${code}</code>${unclosed}${'<'.repeat(50_000)} survivor`)).toBe(
      `<code>${code}</code>${unclosed.replaceAll('proposal', 'pro&shy;pos&shy;al')}${'<'.repeat(50_000)} sur&shy;vi&shy;vor`,
    );
    expect(storyTypography('<span data-story-function>not an identifier</span> &survivor; <code data-story-function>parseURLString</code>'))
      .toBe('not an identifier &survivor; <code>parse<wbr>URL<wbr>String</code>');
  });

  it('resumes prose after matched backtick runs and drops unmatched delimiters', () => {
    expect(prose('a ``b ` c`` & `d` e ```')).toBe('a <code>b &#96; c</code> &amp; <code>d</code> e ');
  });

  it('writes a factual lead for a demo, a quiet shift, a rough shift and a single PR', () => {
    const facts = fixture('good');
    const [item] = facts.shipping;
    if (!item) throw new Error('Missing shipment fixture');
    const one = { ...facts, shipping: [{ ...item, pr: { ...item.pr, number: 1 } }], analysis: 'ranked 1 survivor with SonarQube',
      counts: { ...facts.counts, judged: 1 } };
    const story = (data: Facts) => /<div class="story(?: story--short)?">(?:<p>In .*?<\/p>)?<p>(.*?)<\/p>/.exec(withoutStoryBreaks(renderPage(data)))?.[1];
    expect(story(one)).toBe('When work started at 00:30, 1 survivor was waiting. The crew judged 1 survivor and opened 1 pull request. The crew merged nothing.');
    const quiet = { ...one, shipping: [], analysis: 'No analysis was recorded.', counts: { ...one.counts, judged: 0 } };
    expect(story(quiet)).toBe('Work started at 00:30. The crew judged 0 survivors and opened no pull requests. The crew merged nothing.');
    expect(story(fixture('rough'))).toContain('judged 7 survivors and opened 3 pull requests.');
    const demo = { ...one, analysis: 'Scout found 1 survivor in the sample library.', demo: { scout: 'sample', replies: [], previews: ['sample PR'], killedKeys: [] } };
    expect(story(demo)).toContain('When work started at 00:30, 1 survivor was waiting.');
    expect(story(demo)).toContain('The demo judged 1 survivor and previewed 1 pull request without opening it. Nothing was merged.');
    expect(story(demo)).not.toContain('opened 1 pull request');
    const many = { ...one, analysis: 'ranked 276 survivors' };
    expect(story(many)).toMatch(/^When work started at 00:30, 276 survivors were waiting\./);
    for (const data of [one, quiet, demo, many]) expect(story(data)).not.toMatch(/^\d/);
    expect(renderPage(many)).toContain(`</p></div>\n<p class="glossary">A mutant is a small deliberate bug. A survivor is one your tests didn't notice.</p></article>`);
    const call = (role: 'writer' | 'reviewer', model: string): Facts['calls'][number] => ({ role, model, profile: role, started: one.shift.start,
      elapsed: 1, status: 'completed', tokens: null, blockedUntil: null, reason: null });
    expect(story({ ...one, calls: [call('writer', 'a'), call('reviewer', 'b')] })).toContain('a different model reviewed the work.');
    expect(story({ ...one, calls: [call('writer', 'a'), call('reviewer', 'a')] })).not.toContain('a different model');
    expect(story({ ...one, calls: [call('writer', 'a')] })).not.toContain('a different model');
  });

  const moment = (html: string) => withoutStoryBreaks(region(html, '<p class="best-moment">', '</p>'));

  function momentFixture() {
    const facts = fixture('rough');
    const base = facts.outcomes[0];
    if (!base) throw new Error('Missing outcome fixture');
    const outcome = (name: string, verdict: typeof base.verdict, time: number, reason = 'The assertion checks an internal callback. A second sentence.') => ({
      ...base, key: `src/${name}/index.ts:5:1`, label: `${name} 5:1`, verdict, time, reviewerReason: 'This is the final decision.',
      reviewRejections: [reason], rejections: [`Attempt 1: Reviewer rejected: ${reason}`],
    });
    const time = Date.parse('2026-12-22T01:27:00+05:30');
    return { facts, outcome, time };
  }

  it('leads with the earliest bug after a first rejection, even if other verdicts came earlier', () => {
    const { facts, outcome, time } = momentFixture();
    const id = `${'b'.repeat(64)}-3`;
    facts.outcomes = [outcome('approvedFirst', 'approved', time - 2000), outcome('knownFirst', 'known-upstream', time - 1000),
      outcome('lateBug', 'bug', time + 1000), { ...outcome('earliestBug', 'bug', time), receiptId: id,
        receipts: [{ id, command: 'vitest', output: 'Assertion failed', result: 'reproduced', exitCode: 1, upstreamStatus: null }] }];
    const html = renderPage(facts);
    expect(html).toContain('The crew merged nothing.</p><p class="best-moment">');
    expect(moment(html)).toBe('The Reviewer turned down a test for earliestBug. The Writer went back and returned with a possible bug and a failing run. At 01:27 the Reviewer accepted it as a possible bug. The maintainers have not confirmed it.');
    const recorded = renderPage(facts, undefined, [{ key: 'src/earliestBug/index.ts:5:1', time: Date.parse('2026-12-22T01:24:00+05:30') }]);
    expect(moment(recorded)).toMatch(/^At 01:24 the Reviewer turned down a test for earliestBug\./);
  });

  it('prefers known upstream over approval, and describes an approval without claiming shipment', () => {
    const { facts, outcome, time } = momentFixture();
    const approved = outcome('newTest', 'approved', time);
    const known = outcome('knownIssue', 'known-upstream', time + 1000);
    expect(moment(renderPage({ ...facts, outcomes: [approved, known] })))
      .toBe('The Reviewer turned down a test for knownIssue. The Writer went back and returned with a bug claim. At 01:27 the Reviewer marked it as already reported upstream.');
    expect(moment(renderPage({ ...facts, outcomes: [approved] })))
      .toBe('The Reviewer turned down a test for newTest. The Writer went back and returned with a test. At 01:27 the Reviewer approved it.');
  });

  it('omits the moment when no first proposal was rejected by the Reviewer and later settled', () => {
    const { facts, outcome, time } = momentFixture();
    facts.outcomes = [{ ...outcome('verifierOnly', 'approved', time), rejections: ['Attempt 1: test: failed'] },
      { ...outcome('rejectedLater', 'bug', time), rejections: ['Attempt 2: Reviewer rejected: A later attempt.'] },
      outcome('unsettled', 'needs-maintainer', time)];
    expect(renderPage(facts)).not.toContain('<p class="best-moment">');
  });

  it('leaves out unrecorded times and does not claim a failing run without a receipt', () => {
    const { facts, outcome } = momentFixture();
    facts.outcomes = [{ ...outcome('untimed', 'bug', 0), time: NaN }];
    expect(moment(renderPage(facts))).toBe('The Reviewer turned down a test for untimed. The Writer went back and returned with a possible bug. The Reviewer accepted it as a possible bug. The maintainers have not confirmed it.');
  });

  it('leaves rejection reasons in the Scorecard rather than the lead story', () => {
    const { facts, outcome, time } = momentFixture();
    const html = renderPage({ ...facts, outcomes: [outcome('newTest', 'approved', time)] });
    expect(moment(html)).not.toContain('The assertion checks an internal callback.');
    expect(region(html, '<h2>Scorecard', '</section>')).toContain('The assertion checks an internal callback.');
  });

  it('keeps the Scorecard and Harmless content behind count summaries after the new tests', () => {
    const html = renderPage(fixture('rough'));
    expect(html.indexOf('<h2>The new tests</h2>')).toBeLessThan(html.indexOf('<h2>Scorecard'));
    expect(html).toMatch(/<h2>Scorecard of the (night|shift)<\/h2><details><summary>7 survivors judged<\/summary><p>.*<\/p><table class="scorecard">/);
    expect(html).toContain(`${harmlessList}1 harmless change</summary><ul>`);
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).not.toContain('<script');
  });

  it('summarizes only a complete assertion from the matching reproduced receipt', () => {
    const facts = fixture('rough');
    const base = facts.outcomes[0];
    if (!base) throw new Error('Missing outcome fixture');
    const id = `${'a'.repeat(64)}-1`;
    const renderBug = (output: string) => renderPage({ ...facts, outcomes: [{ ...base, verdict: 'bug', receiptId: id,
      receipts: [{ id, command: 'vitest', result: 'reproduced', exitCode: 1, output, upstreamStatus: 'upstream not checked' }] }] });
    const summary = (html: string) => region(html, '<section id="possible-bugs">', '</section>');
    const piece = (...parts: string[]) => `<span class="assertion-piece">${parts.map((part) => `<span>${part}</span>`).join('<wbr>')}</span>`;
    const lines = (expected: string, got: string) => `<p class="assertion-line">Expected <code>${expected}</code></p><p class="assertion-line">Got <code>${got}</code></p>`;
    const html = renderBug('AssertionError\n\nExpected: "<&>"\nReceived: 42\n');
    expect(summary(html)).toContain(lines(piece('&quot;&lt;&amp;&gt;&quot;'), piece('42')));
    expect(summary(html)).toContain(`<a href="#receipt-${id}">Run receipt</a>`);
    expect(summary(html)).toContain('<h2>Possible bugs</h2><p class="note" id="bug-confirmation">Not confirmed by the maintainers.</p>');
    expect(summary(html)).toContain('The upstream check did not finish for 1 of 1 finding.');
    const receipts = region(html, '<h2>Run receipts</h2>', '</section>');
    expect(receipts).toMatch(new RegExp(`^<details class="receipt-index"><summary aria-controls="receipt-list">1 run receipt</summary></details><div id="receipt-list"><details id="receipt-${id}">`));
    expect(html).toContain('.receipt-index:not([open])+#receipt-list>details:not(:target){display:none}');
    expect(region(html, '@media print{', '</style>')).toContain('.receipt-index:not([open])+#receipt-list{display:none}');
    expect(html.indexOf('<h2>Run receipts</h2>')).toBeGreaterThan(html.indexOf('<h2>The new tests</h2>'));
    expect(receipts).toContain(`Run receipt ${id.slice(0, 12)}</summary>`);
    expect(receipts).toContain(`Receipt ID: <code>${id}</code>`);
    expect(receipts).not.toContain(`Run receipt ${id}</summary>`);
    expect(summary(renderBug('AssertionError: expected 1 to be 2'))).toContain(lines(piece('2'), piece('1')));
    expect(summary(renderBug('- Expected\n+ Received\n\n  [\n-   2,\n+   1,\n  ]\n\n'))).toContain(lines(piece('[ 2, ]'), piece('[ 1, ]')));
    expect(summary(renderBug('Expected: [ "1994-12-30T03:00:00Z", "1994-12-31T03:00:00Z", ]\nReceived: 1994-12-30T04:00:00Z')))
      .toContain(lines(`${piece('[ &quot;1994-12-30T', '03:00:00Z&quot;,')} ${piece('&quot;1994-12-31T', '03:00:00Z&quot;, ]')}`, piece('1994-12-30T', '04:00:00Z')));
    expect(summary(renderBug(`Expected: [${String.raw`"has \"quotes\", and a comma", 'another value'`}]\nReceived: 0`)))
      .toContain(lines(`${piece(String.raw`[&quot;has \&quot;quotes\&quot;, and a comma&quot;,`)} ${piece('&#39;another value&#39;]')}`, piece('0')));
    const dates = '["2009-10-31T00:00:00.000-02:30",2009-11-01T00:00:00.000-02:30,"2009-10-31T00:00:00.000-02:30"]';
    const dateSummary = summary(renderBug(`Expected: ${dates}\nReceived: some-unquoted value`));
    expect(dateSummary).toContain(lines(piece('[&quot;2009-10-31T', '00:00:00.000-02:30&quot;,') +
      piece('2009-11-01T', '00:00:00.000-02:30,') + piece('&quot;2009-10-31T', '00:00:00.000-02:30&quot;]'), piece('some-unquoted value')));
    expect(region(dateSummary, 'Expected <code>', '</code>').replace(/<[^>]*>/g, '').replaceAll('&quot;', '"')).toBe(dates);
    expect(html).toContain('.assertion-line code{font-size:1rem;letter-spacing:-.03em;white-space:pre-wrap;overflow-wrap:normal}');
    expect(html).toContain('.assertion-piece{display:inline-block;max-inline-size:100%;vertical-align:top;white-space:normal}');
    expect(html).toContain('.assertion-piece span{white-space:pre}');
    for (const output of ['TypeError: something broke', 'Expected: 1', 'Expected: [ …(2) ]\nReceived: 2',
      'Expected: 1\nReceived: 2\nExpected: 3\nReceived: 4', '- Expected\n+ Received\n\n- 2\n']) {
      const unreadable = renderBug(output);
      expect(summary(unreadable)).not.toContain('Expected <code>');
      expect(unreadable).toContain(`id="receipt-${id}"`);
    }
  });

  it('lists the recorded test titles and PRs and spells out non-passing SonarQube results', () => {
    const facts = fixture('rough');
    const [first, second] = facts.shipping;
    if (!first?.detail || !second?.detail) throw new Error('Missing shipment details');
    facts.shipping = [{ ...first, gate: 'passed', detail: { ...first.detail, tests: [{ title: 'accepts `Date`', survivors: first.survivors }] } }, second];
    const table = region(renderPage(facts), '<h2>The new tests</h2>', '</section>');
    expect(table).toContain('1 of 2 passed SonarQube.');
    expect(table).not.toContain('(by shipment)');
    expect(table).toContain('<code>add</code><br>accepts <code>Date</code>');
    expect(table).toContain('<a href="https://example.test/pull/2">PR #2</a></span><br>SonarQube failed');
    expect(table).toContain('<th scope="col">PR</th>');
  });

  function localReportFixture() {
    const facts = fixture('good');
    facts.shipping = facts.shipping.slice(0, 2).map((item, i) => ({ ...item, head: `local/test-${String(i + 1)}`,
      gate: 'not-run', pr: { ...item.pr, number: null, url: `file:///local/pr-${String(i + 1)}.json` } }));
    facts.outcomes = [];
    return facts;
  }

  it('keeps the local PR links but shortens their labels in the new tests and notices', () => {
    const html = renderPage(localReportFixture());
    const tests = region(html, '<h2>The new tests</h2>', '</section>');
    const notices = region(html, '<h2>Deaths</h2>', '</section>');
    for (const n of ['1', '2']) {
      const link = `<a href="file:///local/pr-${n}.json">Local PR</a>`;
      expect(tests).toContain(link);
      expect(notices).toContain(link);
    }
    expect(`${tests}${notices}`).not.toContain('Local PR for');
  });

  it('explains once above the table why local PRs did not run SonarQube', () => {
    const html = renderPage(localReportFixture());
    const summary = 'SonarQube was not run: these PRs stayed on this computer.';
    expect(region(html, '<h2>The new tests</h2>', '</section>')).toContain(`<p>${summary}</p><div class="test-tables">`);
    expect(html.split(summary)).toHaveLength(2);
    expect(html).not.toMatch(/0 of 2 passed SonarQube|SonarQube not run/);
  });

  it('counts only the local PRs that ran SonarQube and keeps the note on the others', () => {
    const facts = localReportFixture();
    const checked = facts.shipping[0];
    if (!checked) throw new Error('Missing shipment fixture');
    checked.gate = 'passed';
    const html = renderPage(facts);
    const tests = region(html, '<h2>The new tests</h2>', '</section>');
    expect(tests).toContain('1 of 1 passed SonarQube.');
    expect(tests).toContain('<a href="file:///local/pr-2.json">Local PR</a><br>SonarQube not run');
    expect(tests).not.toContain('<a href="file:///local/pr-1.json">Local PR</a><br>SonarQube not run');
    expect(region(html, '<h2>Deaths</h2>', '</section>')).toContain('<a href="file:///local/pr-2.json">Local PR</a> · SonarQube not run');
  });

  it('groups local reviews in Needs you and moves branch and publishing details below', () => {
    const html = renderPage(localReportFixture());
    const needs = region(html, '<h2>Needs you</h2>', '</aside>');
    expect(needs).toMatch(/^<ol><li><a href="#new-tests">Review 2 local PRs<\/a> — about 2 minutes\.<\/li><\/ol>/);
    expect(html).toContain('<section id="new-tests">');
    const details = region(needs, '<summary>Action details</summary>', '</details>');
    expect(details).toContain('push the branches from the shipping checkout and open pull requests on GitHub');
    expect(details).toContain('<code>local/test-1</code>');
    expect(details).toContain('<code>local/test-2</code>');
  });

  it('omits Possible bugs without a finding and keeps related reports about judged functions otherwise', () => {
    const facts = localReportFixture();
    facts.knownIssues = [{ function: 'add', url: 'https://example.test/issues/1', note: 'Related to add' },
      { function: 'sub', url: 'https://example.test/issues/2', note: 'Sub was also judged this shift' },
      { function: 'unjudged', url: 'https://example.test/issues/3', note: 'Not judged this shift' }];
    const [base] = fixture('rough').outcomes;
    if (!base) throw new Error('Missing outcome fixture');
    const add = { ...base, key: 'src/add/index.ts:1:1', verdict: 'approved' as const };
    const sub = { ...base, key: 'src/sub/index.ts:1:1', verdict: 'approved' as const };
    facts.outcomes = [add, sub];
    const quiet = renderPage(facts);
    expect(quiet).not.toMatch(/<h2>Possible bugs|<h3>Related reports/);
    facts.outcomes = [{ ...add, verdict: 'bug' }, sub];
    const bugs = region(renderPage(facts), '<h2>Possible bugs</h2>', '</section>');
    expect(bugs).toContain('<h3>Related reports</h3>');
    expect(bugs).toContain('https://example.test/issues/1');
    expect(bugs).toContain('https://example.test/issues/2');
    expect(bugs).not.toContain('https://example.test/issues/3');
  });

  it('orders unpromoted deaths by shipment kills, keeping ties in shift order', () => {
    const facts = fixture('good');
    const [first, second, third] = facts.shipping;
    if (!first || !second || !third) throw new Error('Missing shipments');
    facts.shipping = [{ ...second, survivors: second.survivors.slice(0, 1) }, { ...third, survivors: third.survivors.slice(0, 1) },
      { ...first, survivors: [...first.survivors, 'another kill', 'one more kill'] }];
    for (const hole of facts.holes) delete hole.mutator;
    facts.counts.neverReached = 1;
    const deaths = region(renderPage(facts), '<h2>Deaths</h2>', '</section>');
    const cards = deaths.split('<article class="notice">').slice(1);
    expect(cards.map((card) => /pull\/(\d+)/.exec(card)?.[1])).toEqual(['1', '2', '3']);
    expect(cards[0]).toContain('Buried with 3 others.');
    expect(cards[0]).toContain('passed away on');
    expect(cards[0]).toContain('In lieu of flowers, review <a href="https://example.test/pull/1">PR #1</a>.');
    expect(cards[1]).toContain('was laid to rest on');
    expect(cards[2]).toMatch(/<p>On .+, at line \d+, a small bug died\./);
    for (const card of cards.slice(1)) expect(card).not.toMatch(/other mutant|Review <a/);
    expect(deaths).toContain("<strong>What's next:</strong>");
  });

  it('promotes the earliest eligible shipment per operator kind and shows its matching hole', () => {
    const facts = fixture('good');
    const [arithmetic, equality, logical, other] = facts.shipping;
    if (!arithmetic || !equality || !logical || !other) throw new Error('Missing shipment fixtures');
    const hole = (key: string, mutator: string, original: string, mutation: string) => ({ key, label: key, mutator, original, mutation });
    facts.shipping = [
      { ...other, survivors: ['long', 'fallback', 'extra1', 'extra2'] },
      { ...logical, survivors: ['logical'] },
      { ...arithmetic, survivors: ['first', 'arithmetic', 'also-logical'] },
      { ...equality, survivors: ['equality', 'later-arithmetic'] },
    ];
    const long = 'value'.repeat(22);
    facts.holes = [hole('long', 'ArithmeticOperator', `${long} - b`, `${long} + b`),
      hole('fallback', 'ArithmeticOperator', 'a - b', 'a + c'), hole('first', 'BooleanLiteral', 'true', 'false'),
      hole('arithmetic', 'ArithmeticOperator', 'a - b', 'a + b'), hole('also-logical', 'LogicalOperator', 'a && b', 'a || b'),
      hole('logical', 'LogicalOperator', 'a && b', 'a || b'), hole('equality', 'EqualityOperator', 'a <= b', 'a < b'),
      hole('later-arithmetic', 'ArithmeticOperator', 'a * b', 'a / b')];
    const cards = region(renderPage(facts), '<h2>Deaths</h2>', '</section>').split('<article class="notice">').slice(1);
    expect(cards.map((card) => /pull\/(\d+)/.exec(card)?.[1])).toEqual(['1', '2', '3', '4']);
    expect(noticeLines(cards[0] ?? '')).toEqual(['a - b']);
    expect(noticeLines(cards[3] ?? '')).toEqual([`${long} - b`]);
  });

  it('explains and underlines a whole operator even when its mutator was not recorded', () => {
    const facts = fixture('good');
    const notices = region(renderPage(facts), '<h2>Deaths</h2>', '</section>');
    const card = region(notices, '<h3>each<wbr>Day<wbr>Of<wbr>Interval</h3>', '</article>');
    expect(card).toMatch(/^<p class="operator-change"><code>&lt;=<\/code> became <code>&lt;<\/code><\/p><p>.*line 75.*?<\/p><p class="mutation">.*?<\/p><code class="notice-source" tabindex="0" data-line="75">/i);
    expect(card).toContain('<u>&lt;=</u></span><wbr>');
    expect(card).not.toContain('and no test noticed');
    expect(card).not.toContain('Survived every existing test');
    const nonOperator = region(notices, '<h3>compare<wbr>Asc</h3>', '</article>');
    expect(nonOperator).toContain('Survived every existing test');
    expect(nonOperator).not.toContain('operator-change');
  });

  it('credits other kills to the same test only when every recorded title matches', () => {
    const facts = fixture('good');
    const [item] = facts.shipping;
    if (!item?.detail) throw new Error('Missing shipment details');
    const { detail, survivors: [key] } = item;
    if (!key) throw new Error('Missing survivor');
    const title = 'checks the result';
    const card = (survivors: string[], tests: NonNullable<typeof detail.tests>) => {
      facts.shipping = [{ ...item, survivors, detail: { ...detail, tests } }];
      return region(renderPage(facts), '<article class="notice">', '</article>');
    };
    expect(card([key, 'other'], [{ title, survivors: [key, 'other'] }]))
      .toContain('Caught by the test “checks the result”. The same test caught 1 other mutant.');
    expect(card([key, 'other', 'third'], [{ title, survivors: [key, 'other', 'third'] }]))
      .toContain('The same test caught 2 other mutants.');
    expect(card([key, 'other'], [{ title, survivors: [key] }])).toContain('Buried with 1 other.');
    expect(card([key, 'other'], [{ title, survivors: [key] }, { title: 'another test', survivors: ['other'] }]))
      .toContain('Buried with 1 other.');
    const ambiguous = card([key, 'other'], [{ title, survivors: [key, 'other'] }, { title: 'another test', survivors: ['other'] }]);
    expect(ambiguous).toContain('Buried with 1 other.');
    expect(ambiguous).not.toContain('The same test caught');
  });

  it('strips only notice indentation and adds break opportunities without splitting a multi-character operator', () => {
    const name = 'longIdentifier'.repeat(20);
    const shown = `obj.${name}(left,right<=limit, "a & b")  `;
    const source = ` \t ${shown}`;
    const index = source.indexOf('<=');
    const code = noticeCode(source, index, index + 2, 18);
    expect(code).toContain('data-line="18"><span class="notice-piece">obj.</span><wbr>');
    expect(code).toContain(`<span class="notice-piece">${name}(</span><wbr>`);
    expect(code).toContain('left,</span><wbr><span class="notice-piece">right<u>&lt;=</u></span><wbr>');
    expect(region(code, 'data-line="18">', '</code>').replace(/<[^>]+>/g, '')
      .replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&amp;', '&')).toBe(shown);
    const signIn = '"No ChatGPT sign-in at private/session.json"';
    const redacted = noticeCode(signIn, 1, signIn.length - 1).replace(/<[^>]+>/g, '');
    expect(redacted).toBe('&quot;No ChatGPT sign-in at &lt;sign-in file&gt;&quot;');
  });

  it('leads with the promoted catch only when the gate passed', () => {
    const facts = fixture('good');
    const lead = () => region(renderPage(facts), '<div class="story"><p>', '</p>');
    const example = 'In <code>add</code>, a <code>+</code> could become a <code>-</code> and every ex&shy;ist&shy;ing test still passed.';
    expect(lead()).toBe(`${example} A new test now catches it.`);
    expect(renderPage(facts)).toContain(`${example} A new test now catches it.</p><p>Work started at 00:30.`);
    const first = facts.shipping[0];
    if (!first) throw new Error('Missing shipment fixture');
    first.gate = 'failed';
    expect(lead()).toMatch(/^Work started at 00:30\./);
    expect(lead().endsWith(example)).toBe(true);
    for (const hole of facts.holes) delete hole.mutator;
    expect(lead()).not.toContain(example);
  });

  it('splits what is next into recorded unreached and unfinished counts and omits zeros', () => {
    const facts = fixture('good');
    const next = () => region(renderPage(facts), '<p class="next"><strong>What\'s next:</strong> ', '</p>');
    facts.counts = { ...facts.counts, neverReached: 196, unfinished: 2 };
    expect(next()).toBe('196 survivors never reached and 2 unfinished.');
    facts.counts.neverReached = 0;
    expect(next()).toBe('2 survivors unfinished.');
    facts.counts = { ...facts.counts, neverReached: 1, unfinished: 0 };
    expect(next()).toBe('1 survivor never reached.');
    facts.counts.neverReached = 0;
    expect(next()).toBe('');
  });

  it('groups consecutive identical incidents without losing times or inflating the overflow count', () => {
    const facts = fixture('good');
    const time = Date.parse('2026-12-22T03:33:00+05:30');
    const error = 'ship stopped: exit 1: GitHub returned HTTP 503.';
    facts.incidents = [error, error, 'Other incident.', error, 'Fourth line.', 'Fifth line.']
      .map((text, i) => ({ text, time: time + i * 60_000 }));
    facts.phaseSpans = [{ phase: 'ship', start: time + 7 * 60_000, end: time + 8 * 60_000 }];
    const wrong = region(renderPage(facts), '<h2>What went wrong</h2>', '</section>');
    expect(wrong).toContain('03:33 and 03:34 — GitHub returned HTTP 503 while a PR was being shipped. The crew tried again.');
    expect(wrong).toContain('03:35 — Other incident.');
    expect(wrong).toContain('03:36 — GitHub returned HTTP 503');
    expect(wrong).toContain('03:37 — Fourth line.');
    expect(wrong).toContain('<summary>and 1 more</summary><ul><li>03:38 — Fifth line.');
  });

  it('links the review action to the new-tests section without replacing the individual PR links', () => {
    const html = renderPage(fixture('good'));
    const needs = region(html, '<aside class="needs">', '</aside>');
    expect(needs).toContain('<a href="#new-tests">Review 11 PRs</a>');
    expect(needs).toContain('<a href="https://example.test/pull/1">#1</a>');
    expect(html).toContain('<section id="new-tests"><h2>The new tests</h2>');
  });

  it('top-aligns all three new-test tables instead of stretching the shorter table', () => {
    const html = renderPage(fixture('good'));
    expect(html.match(/<table aria-label="New tests, part /g)).toHaveLength(3);
    expect(region(html, '<style>', '</style>')).toMatch(/\.test-tables\{[^}]*align-items:start\}/);
  });

  it('counts upstream checks per finding and labels related reports without repeating links', () => {
    const facts = fixture('rough');
    const [base] = facts.outcomes;
    if (!base) throw new Error('Missing outcome fixture');
    const known = 'https://example.test/pull/32';
    const related = 'https://example.test/pull/33';
    facts.knownIssues = [{ function: 'eachHourOfInterval', url: known, note: 'The same failure.' },
      { function: 'eachHourOfInterval', url: related, note: 'Another report about the function.' },
      { function: 'anotherFunction', url: known, note: 'A different function in the same report.' }];
    facts.outcomes = Array.from({ length: 3 }, (_, i) => {
      const id = `${String(i + 1).repeat(64)}-1`;
      const upstreamStatus = i === 0 ? 'checked' : 'upstream not checked';
      return { ...base, key: `finding-${String(i)}`, label: i === 0 ? 'eachHourOfInterval' : 'related',
        ...(i === 0 ? { verdict: 'known-upstream' as const, upstream: known } : { verdict: 'bug' as const }),
        receiptId: id, receipts: [{ id, command: 'vitest', result: 'reproduced', exitCode: 1, output: 'Assertion failed', upstreamStatus }] };
    });
    const html = renderPage(facts);
    const bugs = region(html, '<section id="possible-bugs">', '</section>');
    const upstream = region(bugs, '<h3>Known upstream</h3><ul>', '</ul>');
    expect(upstream.match(/<li>/g)).toHaveLength(1);
    expect(upstream).toContain(`<li>eachHourOfInterval — <a href="${known}">Known bug, reported upstream</a>`);
    const reports = region(bugs, '<h3>Related reports</h3><ul>', '</ul>');
    expect(reports).toContain(`eachHourOfInterval — <a href="${related}">Related upstream report</a>`);
    expect(reports).toContain('anotherFunction — Related upstream report. A different function in the same report.');
    expect(bugs.split(`href="${known}"`)).toHaveLength(2);
    expect(bugs).not.toContain(`href="${related}">Known bug`);
    const note = 'The upstream check did not finish for 2 of 3 findings.';
    expect(bugs).toContain(note);
    expect(region(html, '<h2>What went wrong</h2>', '</section>')).toContain(note);
  });

  it('uses fixed copy for recorded shipping HTTP errors and writer limits and keeps other reasons', () => {
    const facts = fixture('rough');
    const time = Date.parse('2026-12-22T03:33:00+05:30');
    facts.incidents = [{ time, text: 'ship stopped: exit 1: GitHub returned HTTP 503.' },
      { time: time + 60_000, text: 'Scout stopped: GitHub returned HTTP 504.' }];
    facts.leftUnfinished = [{ key: 'example', label: '', time: null,
      reason: 'Writer stopped early: Tirion reached --max-model-requests without changing files.' }];
    facts.phaseSpans = [];
    const wrong = () => region(renderPage(facts), '<h2>What went wrong</h2>', '</section>');
    expect(wrong()).toContain('03:33 — GitHub returned HTTP 503 while a PR was being shipped.');
    expect(wrong()).not.toContain('The crew tried again.');
    expect(wrong()).toContain('the Writer used all its model requests before finding an answer.');
    expect(wrong()).toContain('03:34 — Scout stopped: GitHub returned HTTP 504.');
    facts.phaseSpans = [{ phase: 'ship', start: time + 1000, end: time + 2000 }];
    expect(wrong()).toContain('03:33 — GitHub returned HTTP 503 while a PR was being shipped. The crew tried again.');
    expect(renderReport(facts)).toContain('ship stopped: exit 1: GitHub returned HTTP 503.');
  });

  it('does not truncate a harmless reason inside a bare regular expression', () => {
    const facts = fixture('rough');
    const [base] = facts.outcomes;
    if (!base) throw new Error('Missing outcome fixture');
    const regex = "/^'([^]*?)'?$/";
    const reason = `cleanEscapedString is non-exported and its only call site guarantees the input starts with a single quote; ${regex} matches every such string, including a lone quote and unterminated strings.`;
    const harmless = (reviewerReason: string) => region(renderPage({ ...facts, outcomes: [{ ...base, label: 'Example',
      verdict: 'equivalent', reviewerReason }] }), '<h2>Harmless (the change makes no difference)</h2>', '</section>');
    expect(harmless(reason)).toContain('Example: The change gives users the same result.');
    expect(harmless(`The pattern ${regex} matches the input. The second sentence stays hidden.`))
      .toContain(`Example: The pattern ${regex.replaceAll("'", '&#39;')} matches the input.</li>`);
  });

  it('preserves the bytes rendered from the tracked saved night shape', () => {
    expect(createHash('sha256').update(renderPage(fixture('rough'))).digest('hex')).toMatchInlineSnapshot(`"b875d4ef368e1f9795e09d7da3b4b7ec479438942eabb42f1352da2f4d305120"`);
  });

  it('preserves the bytes rendered from the saved official night', () => {
    const saved = new URL('../../runs/report-2026-12-21.json', import.meta.url);
    const published = new URL('../../site/official/report-2026-12-21-newspaper.html', import.meta.url);
    const cwd = mkdtempSync(join(tmpdir(), 'gs-official-page-'));
    // The CLI stamps the edition with the current date; use the published layout date.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T12:00:00Z'));
    try {
      const copy = join(cwd, 'report-2026-12-21.json');
      copyFileSync(saved, copy);
      const output = runReportPage([copy, '--newspaper', 'report-2026-12-21.html']);
      const html = readFileSync(output, 'utf8');
      const story = region(html, '<div class="story">', '</div>');
      expect(story).toContain('<code>difference<wbr>In<wbr>Days</code>');
      expect(withoutStoryBreaks(story)).toMatch(/^<p>In <code>differenceInDays<\/code>, a <code>-<\/code> could become a <code>\+<\/code> and every existing test still passed\. A new test now catches it\.<\/p><p>When work started at 00:16, .*?<\/p><p class="best-moment">The Reviewer/);
      const front = region(html, '<h2>Deaths</h2>', '<details>');
      expect([...front.matchAll(/<h3>(.*?)<\/h3>/g)].map((match) => match[1]?.replaceAll('<wbr>', '')))
        .toEqual(['differenceInDays', 'areIntervalsOverlapping', 'differenceInMonths']);
      expect([...front.matchAll(/<a href="[^"]+">PR #(\d+)<\/a>/g)].map((match) => match[1])).toEqual(['35', '33', '31']);
      // Keep the published edition intact. Update only the four renamed row headings
      // in the expected HTML, then still compare every byte of the rendered page.
      const expected = readFileSync(published, 'utf8').replaceAll('\r\n', '\n')
        .replace(/<th scope="row">[^<]+(?=<\/th><td>78 survivors judged\.)/, '<th scope="row">35 killed, 3 not killed, in 6.4 hours')
        .replace(/(<th scope="row">)[^<]+(?=<\/th><td>4 mutants killed by the test)/, '$1Best single test')
        .replace(/(<th scope="row">)[^<]+(?=<\/th><td>2 survivors unfinished when the shift ended)/, '$1Unfinished')
        .replace(/(<th scope="row">)[^:<]+(?=: \d+ \([^<]+\)<\/th><td>Short provider or network pauses)/, '$1Short waits');
      expect(html.replaceAll('\r\n', '\n')).toBe(expected);
    } finally {
      now.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('renders the saved night from brief 44 when the local evidence is available', () => {
    const saved = new URL('../../brief-data/report.json', import.meta.url);
    if (!existsSync(saved)) return;
    const cwd = mkdtempSync(join(tmpdir(), 'gs-brief-47-'));
    let html: string;
    try {
      const copy = join(cwd, 'report.json');
      copyFileSync(saved, copy);
      html = readFileSync(renderSavedReport(copy), 'utf8');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
    expect(region(html, '<div class="story">', '</div>')).toMatch(/<p>When work started at 00:16, 276 sur&shy;vi&shy;vors were waiting\./);
    expect(moment(html)).toBe('The Reviewer turned down a test for eachDayOfInterval. The Writer went back and returned with a possible bug and a failing run. At 01:27 the Reviewer accepted it as a possible bug. The maintainers have not confirmed it.');
    const wrong = region(html, '<h2>What went wrong</h2>', '</section>');
    const upstream = 'The upstream check did not finish for 9 of 9 findings.';
    expect(wrong).toContain(upstream);
    expect(region(html, '<h2>Possible bugs</h2>', '</section>')).toContain(upstream);
    expect(wrong).toContain('03:33 and 03:34 — GitHub returned HTTP 503 while a PR was being shipped. The crew tried again.');
    expect(wrong).toContain('the Writer used all its model requests before finding an answer.');
    expect(region(html, '<h2>Harmless (the change makes no difference)</h2>', '</section>')).not.toContain('the input starts with a single quote;');
  });

  it('writes a separate newspaper edition and refuses paths as original file names', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gs-newspaper-'));
    const input = join(cwd, 'report.json');
    const original = join(cwd, 'report.html');
    const json = JSON.stringify(fixture('good'));
    try {
      writeFileSync(input, json);
      writeFileSync(original, 'original report');
      const output = runReportPage([input, '--newspaper', 'report.html']);
      expect(output).toBe(join(cwd, 'report-newspaper.html'));
      const html = readFileSync(output, 'utf8');
      expect(html).toMatch(/This edition was laid out again on \d+ \w+ \d{4} from the night's saved results\. The numbers and findings are unchanged\./);
      expect(html).toContain('<a href="./report.html">Original report</a>');
      for (const name of ['../report.html', './report.html', 'dir\\report.html', 'C:report.html', 'https://test/report.html', 'report.htm', 'REPORT-newspaper.html']) {
        expect(() => runReportPage([input, '--newspaper', name])).toThrow('plain .html file name');
      }
      expect(readFileSync(input, 'utf8')).toBe(json);
      expect(readFileSync(original, 'utf8')).toBe('original report');
      expect(readFileSync(output, 'utf8')).toBe(html);
    } finally { rmSync(cwd, { force: true, recursive: true }); }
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
      expect(readdirSync(cwd).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)).toEqual(['proof-ledger.sqlite', 'report.html', 'report.json']);
    } finally { rmSync(cwd, { force: true, recursive: true }); }
  });
});
