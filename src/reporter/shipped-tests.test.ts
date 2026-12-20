import { expect, it } from 'vitest';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import type { Shipment } from './facts.js';
import type { Outcome } from '../hunt/results.js';
import { shippedTests } from './shipped-tests.js';

const file = 'src/demo/index.ts';
const mutant = (line: number): Survivor => ({ file, line, endLine: line, column: 1, endColumn: 2,
  mutatorName: 'ArithmeticOperator', originalLine: 'a + b', mutatedLine: 'a - b', replacement: '-', status: 'Survived' });
const [first, second, third] = [mutant(1), mutant(2), mutant(3)] as const;
const cases = [first, second, third];
const shipping: Shipment = { file, base: 'base', head: 'head', sha: 'verified', pr: { number: 1, url: 'https://example.test/pull/1' },
  pending: false, gate: 'not-run', survivors: cases.map(survivorKey), dropped: [] };

it('attributes only accepted single-test proposals whose titles are in the verified combined patch', () => {
  const line = '+test("first case", () => {});';
  const other = '+it(`second case`, () => {});';
  const patch = `@@ -0,0 +1,2 @@\n${line}\n${other}`;
  const combined = { patch, claims: cases, baseline: [], evidence: '', accepted: ['one', 'two', 'different', 'multi'], dropped: [] };
  const proposals = [
    { key: 'one', patch: `@@ -0,0 +1 @@\n${line}`, claims: [first, second] },
    { key: 'two', patch: `@@ -0,0 +1 @@\n${other}`, claims: [third] },
    { key: 'different', patch: '@@ -0,0 +1 @@\n+it("Not in shipment", () => {});', claims: [first] },
    { key: 'not-accepted', patch: `@@ -0,0 +1 @@\n${other}`, claims: [first] },
    { key: 'multi', patch: `@@ -0,0 +1 @@\n${line}`, claims: [third] },
  ];
  const approval = (addedTests: number) => ({ attempts: [{ verification: { verdict: 'accepted', addedTests } }] }) as Outcome;
  const approvals = new Map(proposals.map(({ key }) => [key, approval(key === 'multi' ? 2 : 1)]));
  expect(shippedTests(shipping, 2, patch, { combined, proposals, approvals })).toEqual([
    { title: 'first case', survivors: [survivorKey(first), survivorKey(second)] },
    { title: 'second case', survivors: [survivorKey(third)] },
  ]);
  expect(shippedTests(shipping, 2, patch)).toEqual([]);
});

it('counts a verified single test without guessing its title, and excludes unfinished shipments', () => {
  const patch = '@@ -0,0 +1 @@\n+test(dynamicTitle, () => {});';
  expect(shippedTests(shipping, 1, patch)).toEqual([{ survivors: shipping.survivors }]);
  expect(shippedTests({ ...shipping, pending: true }, 1, patch)).toEqual([]);
  expect(shippedTests({ ...shipping, sha: null }, 1, patch)).toEqual([]);
});
