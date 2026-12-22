import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

it('uses each copy’s own commit, survivor keys and exact text after the current state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-copied-rulings-'));
  const older = join(dir, 'older');
  const newer = join(dir, 'newer');
  const priorSha = 'b'.repeat(40);
  const target = 'fixture';
  const item = (label: string, overrides: Partial<Survivor> = {}) => {
    const survivor = { ...mutation, file: `src/${label}/index.ts`, ...overrides };
    return { ...survivor, key: survivorKey(survivor) };
  };
  const current = item('current');
  const old = item('old');
  const recent = item('recent');
  const different = item('different', { originalLine: 'current(foo\nbaz) + 1' });
  const mutator = item('mutator', { mutatorName: 'Other' });
  const replacement = item('replacement', { replacement: '1' });
  const record = (key: string, reason: string, commit = priorSha, name = target) =>
    ({ key, target: name, sha: commit, attempts: [test('reject', reason)] });
  const outcomes = (path: string, records: ReturnType<typeof record>[]) => { writeFileSync(join(path, 'outcomes.jsonl'), records.map((value) => JSON.stringify(value)).join('\n')); };
  try {
    outcomes(dir, [record(current.key, 'Current state', sha), record(current.key, 'Different current-state commit')]);
    for (const [path, survivors] of [[older, [old]], [newer, [recent, different, mutator, replacement]]] as const) {
      mkdirSync(path);
      writeFileSync(join(path, 'survivors.json'), JSON.stringify({ target, sha: priorSha, survivors }));
    }
    outcomes(older, [record(old.key, 'Older state')]);
    outcomes(newer, [record(recent.key, 'Newer state'), record(different.key, 'Wrong text'), record(mutator.key, 'Wrong mutator'),
      record(replacement.key, 'Wrong replacement'), record(recent.key, 'Different saved commit', sha),
      record(recent.key, 'Wrong target', priorSha, 'another'), record(current.key, 'Not in the copy')]);
    const rulings = earlierRulings(dir, target, sha, mutation, (key) => key === current.key ? current : undefined, [older, newer]);
    expect(rulings.map(({ reason, source }) => [reason, source]))
      .toEqual([['Current state', undefined], ['Newer state', 'earlier night'], ['Older state', 'earlier night']]);
    const prompt = reviewerPrompt('Review {{file}}', target, mutation, 'patch', 'passed', rulings);
    expect(prompt).toContain('Judge this proposal on its own evidence.');
    expect(prompt).toContain('"source":"earlier night"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('adds no bytes to the rendered prompt when there are no rulings', () => {
  const template = 'Review {{file}} for {{project}}: {{proposal}}\r\nVerifier evidence: {{evidence}}\r\n';
  expect(reviewerPrompt(template, 'fixture', mutation, 'patch', 'passed', []))
    .toBe('Review src/current/index.ts for fixture: patch\nVerifier evidence: passed');
});
