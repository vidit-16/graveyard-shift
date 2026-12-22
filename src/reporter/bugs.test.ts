import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOmegaProofReceipt } from '@future-agi/omega-core';
import { expect, it } from 'vitest';
import { publishOutcome, verdictReceiptId, type Outcome } from '../hunt/results.js';
import type { UpstreamSearch } from '../hunt/upstream.js';
import { openProofLedger, recordVerdict, verifyLedger } from '../ledger.js';
import { parseBugDecision } from '../reviewer/bug.js';
import type { RunReceipt } from '../verifier/reproduction.js';
import { describeOutcome, type Facts } from './facts.js';
import { renderPage } from './page.js';
import { renderReport } from './render.js';
import { dateFnsBugs } from './test/date-fns-bugs.js';

const fixture = () => JSON.parse(readFileSync(new URL('./test/bad.json', import.meta.url), 'utf8')) as Facts;
const upstream: UpstreamSearch = { status: 'checked', candidates: [
  { number: 4452, state: 'open', title: 'Intervals across time zone transitions', url: 'https://github.com/date-fns/date-fns/issues/4452' },
  { number: 4496, state: 'open', title: 'Fix minute intervals in a repeated hour', url: 'https://github.com/date-fns/date-fns/pull/4496' },
  { number: 4444, state: 'closed', title: 'An old report', url: 'https://github.com/date-fns/date-fns/issues/4444' },
], knownIssues: [{ function: 'addBusinessDays', note: 'Invalid amounts lose the subclass', url: 'https://github.com/date-fns/date-fns/pull/4349' }] };
const models = { writer: { profile: 'writer', model: 'writer' }, reviewer: { profile: 'reviewer', model: 'reviewer' } };
const command = 'npx vitest run -c vitest.stryker.config.ts';
const sample: RunReceipt = { command, exitCode: 1, output: 'AssertionError: expected 1 to be 2', result: 'reproduced' };

it('validates, seals, and reports the five interval and distance probes plus the three Norfolk cases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-bug-fixtures-'));
  const facts = fixture();
  try {
    const ledger = openProofLedger(dir);
    try {
      for (const probe of dateFnsBugs) {
        const file = `src/${probe.name}/index.ts`;
        const reproduction = { ...sample, command: `${command} src/${probe.name}/test.ts`,
          output: `${probe.inputs}\nActual: ${probe.actual}\nExpected: ${probe.expected}` };
        const { inputs, actual, expected, name, ...proposed } = probe;
        const review = { ...parseBugDecision(JSON.stringify(proposed), reproduction, upstream, file), model: models.reviewer.model, promptHash: 'review', calls: [] };
        const outcome: Outcome = { target: 'date-fns', sha: 'd463236df', key: `${file}:1`, promptHash: 'writer',
          verdict: review.decision, review, attempts: [{ number: 1, writerModel: models.writer.model, reproduction, upstream, review,
            writer: { answer: `POSSIBLE BUG: ${inputs}; actual ${actual}; expected ${expected}`, tokens: {}, subscription_covered_usd_micros: null },
            verification: null, claim: { verdict: 'possible-bug-claimed', explanation: inputs } }] };
        recordVerdict(ledger, outcome, null, models.writer, models.reviewer);
        publishOutcome(dir, outcome, undefined);
        facts.outcomes.push({ ...describeOutcome(outcome, () => name), time: facts.finished });
      }
    } finally { ledger.close?.(); }
    const stored = readFileSync(join(dir, 'outcomes.jsonl'), 'utf8').trimEnd().split('\n').map((entry) => JSON.parse(entry) as Outcome);
    const { entries } = verifyLedger(dir, {});
    const page = renderPage(facts);
    const report = renderReport(facts);
    const needs = page.split('<aside class="needs">')[1]?.split('</aside>')[0] ?? '';
    expect(needs).toContain('<a href="#possible-bugs">Check 5 possible bugs</a> — about 50 minutes.');
    const briefs = page.split('<div class="bug-briefs">')[1]?.split('</div>')[0] ?? '';
    expect(briefs.match(/>Run receipt<\/a>/g)).toHaveLength(5);
    expect(page.match(/<h3>Known upstream<\/h3>/g)).toHaveLength(1);
    expect(entries).toHaveLength(8);
    for (const [index, probe] of dateFnsBugs.entries()) {
      const outcome = stored[index];
      const entry = entries[index];
      if (!outcome || !entry) throw new Error('Missing saved verdict');
      expect(outcome.verdict).toBe(probe.decision);
      const id = verdictReceiptId(outcome);
      expect(entry.decision.id).toBe(id);
      const metadata = parseOmegaProofReceipt(entry.decision.metadata?.evidenceProofReceipt).metadata;
      expect(metadata).toMatchObject({ verdict: probe.decision, reproductions: [{ exitCode: 1,
        output: `${probe.inputs}\nActual: ${probe.actual}\nExpected: ${probe.expected}` }] });
      for (const text of [page, report]) {
        expect(text).toContain(`#receipt-${id}-1`);
        expect(text).toContain(`id="receipt-${id}-1"`);
        expect(text).toContain(probe.name);
      }
      if (probe.decision === 'bug') {
        expect(briefs).toContain(probe.promise);
        expect(briefs).toContain(probe.when);
      } else {
        expect(briefs).not.toContain(probe.name);
        expect(page).toContain(`href="${probe.upstream}">Known bug, reported upstream`);
      }
    }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

it('rejects unsupported verdicts and accepts direct evidence of intent or misuse', () => {
  const parse = (verdict: object, run: RunReceipt | undefined = sample) =>
    parseBugDecision(JSON.stringify({ reason: 'A reason', ...verdict }), run, upstream, 'src/example/index.ts');
  const bug = { decision: 'bug', promise: 'A promise', when: 'A specific circumstance' };
  expect(() => parseBugDecision(JSON.stringify(bug), undefined, upstream, 'src/example/index.ts')).toThrow();
  expect(() => parse(bug, { ...sample, result: 'not-reproduced', exitCode: 0 })).toThrow();
  expect(() => parse({ ...bug, when: '' })).toThrow();
  expect(() => parse({ ...bug, promise: 'two\nlines' })).toThrow();
  expect(() => parse({ decision: 'known-upstream', upstream: 'https://github.com/other/repo/issues/4452' })).toThrow();
  expect(() => parse({ decision: 'known-upstream', upstream: upstream.candidates[2]?.url })).toThrow();
  expect(() => parse({ decision: 'not-a-bug', reason: 'Test: src/other/test.ts — the sibling does the same thing' })).toThrow();
  expect(() => parse({ decision: 'not-a-bug', reason: 'The sibling does the same thing' })).toThrow();
  for (const reason of ['Misuse — the argument must be a date', 'Docs: docs/API.md — the API returns the floor',
    'Docs: src/example/index.ts — the JSDoc specifies zero', 'Test: src/example/test.ts — this test requires zero']) {
    expect(parse({ decision: 'not-a-bug', reason })).toEqual({ decision: 'not-a-bug', reason });
  }
  expect(parse({ decision: 'needs-maintainer' })).toEqual({ decision: 'needs-maintainer', reason: 'A reason' });
});

it('never displays an unreceipted or legacy claim as a bug, and groups closed decisions separately', () => {
  const facts = fixture();
  const row = { label: 'Unverified label', key: 'src/x/index.ts:1', time: facts.finished, reason: 'Reason',
    reviewerReason: null, approvedTests: null, rejections: [] };
  facts.outcomes = [{ ...row, verdict: 'bug', promise: 'a promise', when: 'when' }, { ...row, verdict: 'possible-bug' },
    { ...row, label: 'Intended result', verdict: 'not-a-bug' }, { ...row, label: 'Passes now', verdict: 'not-reproduced' }];
  const page = renderPage(facts);
  expect(page).toContain('<a href="#possible-bugs">Check 2 possible bugs</a> — about 20 minutes.');
  expect(page).toMatch(/Needs a maintainer\.<\/p><p>When: when\.<\/p>\s*<p>The docs say: a promise\.<\/p>\s*<p>No run receipt recorded\./);
  expect(page).not.toContain(' — Bug.');
  expect(page).toContain('not settled (older run)');
  expect(page).toContain('<summary>Known upstream and not bugs</summary><ul><li>Intended result — Not a bug: Reason.');
  expect(page).toContain('Passes now — not reproduced');
});
