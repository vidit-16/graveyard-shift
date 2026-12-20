import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { survivorKey } from '../scout/survivors.js';
import { combine, restoreCombined } from './combine.js';
import { addedLines, headFor, prBody, publishBranch, reproducibleCommit, shipAuthor } from './delivery.js';
import type { Remote } from './remote.js';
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

it('rejects missing tests and claims and restores an empty combination to the baseline', async () => {
  const first = mutant(1);
  const patch = await proposal(repo, first, 'test 1');
  await expect(combine(fixtureRunner(), repo, '.', 'vitest run', first, [{ ...patch, claims: [] }])).rejects.toThrow('must claim at least one');
  await restoreCombined((args, cwd) => git(args, cwd), repo, '.', '');
  expect(readFileSync(join(repo, testPath), 'utf8')).toBe('old\nend\n');
  await git(['rm', '--', testPath], repo);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Remove the test file.'], repo);
  await expect(combine(fixtureRunner(), repo, '.', 'vitest run', first, [patch])).rejects.toThrow('Expected a regular test file');
}, 60_000);

it('preserves CRLF and verifies identical edits without counting the test twice', async () => {
  writeFileSync(join(repo, testPath), 'old\r\nend\r\n');
  await git(['add', '--', testPath], repo);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Use CRLF in the test file.'], repo);
  writeFileSync(join(repo, testPath), 'old\r\ntest 1\r\nend\r\n');
  const patch = await git(['diff', '--', testPath], repo);
  const first = mutant(1);
  const sameEdit = [1, 2].map((index) => ({ key: String(index), patch, claims: [first] }));
  const result = await combine(fixtureRunner(), repo, '.', 'vitest run', first, sameEdit);
  expect(result.accepted).toEqual(['1', '2']);
  expect(result.claims).toEqual([first]);
  expect(result.testCount).toBe(1);
  expect(readFileSync(join(repo, testPath), 'utf8')).toBe('old\r\ntest 1\r\nend\r\n');
}, 60_000);

it('publishes only when the destination still matches the recorded branch', async () => {
  const branch = vi.fn<Remote['branch']>().mockResolvedValue('other')
    .mockResolvedValueOnce('wanted').mockResolvedValueOnce('old').mockResolvedValueOnce(null);
  const push = vi.fn<Remote['push']>().mockResolvedValue(undefined);
  const remote: Remote = { branch, push, find: vi.fn(), fetchHead: vi.fn(), open: vi.fn(), label: vi.fn() };
  expect(await publishBranch(remote, 'night', 'wanted')).toBeNull();
  expect(push).not.toHaveBeenCalled();
  expect(await publishBranch(remote, 'night', 'wanted', 'old')).toBeNull();
  expect(await publishBranch(remote, 'night', 'wanted', 'old')).toBe('Conflicting branch night: expected old, found no branch.');
  expect(await publishBranch(remote, 'night', 'wanted')).toBe('Conflicting branch night: expected no branch, found other.');
  expect(push).toHaveBeenCalledExactlyOnceWith('night', 'wanted');
});

it('counts additions only inside hunks and uses stable distinct branch names for unusual paths', () => {
  expect(addedLines('diff --git a/x b/x\n+++ b/x\n@@ -1 +1,2 @@\n same\n+test\ndiff --git a/y b/y\n+++ b/y\n@@ -1 +1 @@\n-old\n+new')).toBe(2);
  expect(headFor('night', 'src/add/index.ts', 1)).toBe('graveyard-shift/night/add');
  expect(headFor('night', 'file.ts', 2)).toMatch(/^graveyard-shift\/night\/file\.[\da-f]+-2$/);
  expect(headFor('night', 'src/a space/index.ts', 1)).not.toContain(' ');
});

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
