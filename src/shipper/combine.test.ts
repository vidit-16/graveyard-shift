import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { survivorKey } from '../scout/survivors.js';
import { combine, restoreCombined } from './combine.js';
import { prBody, reproducibleCommit, shipAuthor } from './delivery.js';
import { candidates, fixtureRepo, fixtureRunner, git, mutant, proposal, source, testPath } from './fixture.test-support.js';

let repo: string;
beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), 'gs-combine-test-'));
  await fixtureRepo(repo);
});
afterEach(() => { rmSync(repo, { recursive: true, force: true, maxRetries: 5 }); });

it('unions insertions at the same spot in key order and drops only the broken patch', async () => {
  const [first = mutant(1), broken = mutant(2), last = mutant(3)] = candidates;
  const patches = [await proposal(repo, last, 'test 3'), await proposal(repo, broken, 'broken'), await proposal(repo, first, 'test 1')];
  const result = await combine(fixtureRunner(), repo, '.', 'vitest run', first, patches);
  expect(result.accepted).toEqual([survivorKey(first), survivorKey(last)]);
  expect(result.claims.map(survivorKey)).toEqual(result.accepted);
  expect(result.dropped.map(({ key }) => key)).toEqual([survivorKey(broken)]);
  expect(result.dropped[0]?.reason).toContain('Test failed');
  expect(readFileSync(join(repo, testPath), 'utf8')).toBe('old\ntest 1\ntest 3\nend\n');
  await restoreCombined((args, cwd) => git(args, cwd), repo, '.', result.patch);
  expect(readFileSync(join(repo, testPath), 'utf8')).toBe('old\ntest 1\ntest 3\nend\n');
}, 60_000);

it('drops a patch that does not kill every survivor it claims', async () => {
  const first = mutant(1);
  const patch = await proposal(repo, first, 'test 1');
  patch.claims.push(mutant(2));
  const result = await combine(fixtureRunner(), repo, '.', 'vitest run', first, [patch]);
  expect(result.accepted).toEqual([]);
  expect(result.dropped.map(({ key }) => key)).toEqual([patch.key]);
  expect(result.dropped[0]?.reason).toContain('Not all claimed survivors');
  expect(result.patch).toBe('');
}, 60_000);

it('leaves out the later patch when it adds the same test title in that suite', async () => {
  const first = mutant(1);
  const second = mutant(2);
  const result = await combine(fixtureRunner(), repo, '.', 'vitest run', first, [
    await proposal(repo, first, 'same title\ntest 1'), await proposal(repo, second, 'same title\ntest 2'),
  ]);
  expect(result.accepted).toEqual([survivorKey(first)]);
  expect(result.dropped).toEqual([{ key: survivorKey(second), reason: 'diff: Duplicate test title in the same suite: same title.' }]);
}, 60_000);

it('renders mutation diffs without JSON quoting and uses a fence longer than the snippets', () => {
  const result = { claims: [{ ...mutant(1), originalLine: '  "original"\n`````', mutatedLine: '  "mutated"' }],
    accepted: [], patch: '', baseline: [], evidence: '', dropped: [{ key: 'patch', reason: 'Failed\nwith detail' }] };
  const text = prBody(result, 'ledger-id', 'github');
  expect(text).toMatch(/^This PR adds regression tests for the mutations below and changes only tests\./);
  expect(text).toContain('` src/add/index.ts `, ` add 1:1 `\n\n``````diff\n-   "original"\n- `````\n+   "mutated"\n``````');
  expect(text).toContain('The test file passed 20 times in a row.');
  expect(text).toContain('Proof ledger hash: ledger-id.');
  expect(text).toContain('- patch: Failed with detail');
  expect(prBody(result, 'ledger-id', 'github', { [survivorKey(mutant(1))]: 'add 1:1 → -' }))
    .toContain('` src/add/index.ts `, ` add 1:1 → - `');
});

it('rebuilds the same test-only commit even when the ordinary index holds unrelated edits', async () => {
  const runner = fixtureRunner();
  const parent = (await git(['rev-parse', 'HEAD'], repo)).trim();
  writeFileSync(join(repo, source), 'Unrelated index change.\n');
  await git(['add', '--', source], repo);
  writeFileSync(join(repo, testPath), 'old\ntest 1\nend\n');
  const metadata = { author: shipAuthor, date: '2026-01-01T01:00:00Z', message: 'Add regression tests.' };
  const first = await reproducibleCommit(runner, repo, testPath, parent, metadata);
  expect(await reproducibleCommit(runner, repo, testPath, parent, metadata)).toBe(first);
  expect((await git(['diff', '--name-only', parent, first], repo)).trim()).toBe(testPath);
  expect((await git(['diff', '--cached', '--name-only'], repo)).trim()).toBe(source);
}, 60_000);
