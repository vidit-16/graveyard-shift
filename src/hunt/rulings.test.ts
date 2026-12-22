import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { reviewerPrompt } from '../reviewer/index.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { earlierRulings } from './rulings.js';

const mutation: Survivor = { file: 'src/current/index.ts', line: 9, column: 9, endLine: 10, endColumn: 4,
  mutatorName: 'Block', replacement: '', originalLine: 'current(foo\nbar) + 1', mutatedLine: 'current() + 1', status: 'Survived' };
const sha = 'a'.repeat(40);
const test = (decision: string, reason: string) => ({ verification: { verdict: 'accepted' }, review: { decision, reason } });

it('takes the newest three matching attempt rulings, including superseded rejections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-rulings-'));
  try {
    const survivors = new Map<string, Survivor>();
    const prior = (name: string, attempts: unknown[], overrides: Partial<Survivor> = {}) => {
      const item = { ...mutation, file: `src/${name}/index.ts`, column: 3, originalLine: 'x(foo\nbar) + 1', ...overrides };
      const key = survivorKey(item);
      survivors.set(key, item);
      return { key, target: 'fixture', sha, attempts };
    };
    writeFileSync(join(dir, 'outcomes.jsonl'), [
      prior('oldest', [test('approve', 'Too old')]), null, prior('older', [test('reject', 'Still relevant')]),
      prior('revision', [test('reject', 'Clock shifted\nby 6 hours'), { verification: null, review: { decision: 'approve', reason: 'R'.repeat(300) } }]),
      prior('different-original', [test('approve', 'Wrong text')], { originalLine: 'x(foo\nbaz) + 1' }),
      prior('different-replacement', [test('approve', 'Wrong replacement')], { replacement: '0' }),
      prior('different-mutator', [test('approve', 'Wrong mutator')], { mutatorName: 'Other' }),
      { ...prior('other-target', [test('approve', 'Wrong target')]), target: 'other' },
      { ...prior('other-commit', [test('approve', 'Wrong commit')]), sha: 'b'.repeat(40) },
      prior('unreviewed', [test('unreviewed', 'No ruling')]),
    ].map((record) => JSON.stringify(record)).join('\n') + '\nnot JSON\n');
    const rulings = earlierRulings(dir, 'fixture', sha, mutation, (key) => survivors.get(key));
    expect(rulings).toEqual([
      { function: 'revision', kind: 'claim', decision: 'approve', reason: `${'R'.repeat(239)}…` },
      { function: 'revision', kind: 'test', decision: 'reject', reason: 'Clock shifted by 6 hours' },
      { function: 'older', kind: 'test', decision: 'reject', reason: 'Still relevant' },
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('adds no bytes to the rendered prompt when there are no rulings', () => {
  const template = 'Review {{file}} for {{project}}: {{proposal}}\r\nVerifier evidence: {{evidence}}\r\n';
  expect(reviewerPrompt(template, 'fixture', mutation, 'patch', 'passed', []))
    .toBe('Review src/current/index.ts for fixture: patch\nVerifier evidence: passed');
});
