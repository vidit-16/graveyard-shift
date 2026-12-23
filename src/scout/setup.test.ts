import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import { fixtureRepo, fixtureRunner, git, testPath } from '../shipper/fixture.test-support.js';
import { checkoutActivities, gitRunner, resetCheckout } from './setup.js';
import type { Target } from './target.js';

let dir: string;
let repo: string;
let work: string;
let worktree: string;
let gitFolders: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gs-setup-'));
  repo = join(dir, 'source');
  work = join(dir, 'outer', 'state', 'work');
  worktree = join(work, 'scout');
  gitFolders = [];
  mkdirSync(repo);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

async function prepare(sha: string) {
  const runner = fixtureRunner();
  const run = runner.run.bind(runner);
  runner.run = (request) => { gitFolders.push(request.cwd); return run(request); };
  const target = { repo, packageDir: '.', install: 'setup', addStryker: 'setup' } as Target;
  await resetCheckout(gitRunner(runner), worktree, worktree, () => {});
  const [step] = checkoutActivities(process.cwd(), worktree, worktree, target, sha, gitRunner(runner), runner, activity);
  if (!step) throw new Error('Missing prepare step');
  const journal = await openScoutJournal(join(dir, 'journal'), 'scout:demo', sha);
  try { expect((await journal.run([step])).steps).toMatchObject([{ status: 'succeeded' }]); }
  finally { journal.close(); }
}

it('clones again over a folder without its own .git and leaves the outer repository alone', async () => {
  const sha = await fixtureRepo(repo);
  const outer = join(dir, 'outer');
  mkdirSync(outer);
  const outerSha = await fixtureRepo(outer);
  writeFileSync(join(outer, testPath), 'edited by a person\n');
  writeFileSync(join(outer, 'src', 'new.ts'), 'not committed\n');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'leftover.ts'), '');
  const status = await git(['status', '--porcelain'], outer);

  await prepare(sha);
  expect(gitFolders).not.toContain(worktree);
  expect((await git(['rev-parse', 'HEAD'], worktree)).trim()).toBe(sha);
  expect(existsSync(join(worktree, 'src', 'leftover.ts'))).toBe(false);
  expect(readdirSync(work)).toEqual(['scout']);
  expect((await git(['rev-parse', 'HEAD'], outer)).trim()).toBe(outerSha);
  expect(await git(['status', '--porcelain'], outer)).toBe(status);
  expect(readFileSync(join(outer, testPath), 'utf8')).toBe('edited by a person\n');
});

it('replaces a complete checkout of an older commit and removes the old one', async () => {
  await prepare(await fixtureRepo(repo));
  writeFileSync(join(repo, 'src', 'later.ts'), 'later\n');
  await git(['add', '--', 'src'], repo);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Add a file.'], repo);
  const sha = (await git(['rev-parse', 'HEAD'], repo)).trim();
  await prepare(sha);
  expect((await git(['rev-parse', 'HEAD'], worktree)).trim()).toBe(sha);
  expect(existsSync(join(worktree, 'src', 'later.ts'))).toBe(true);
  expect(readdirSync(work)).toEqual(['scout']);
});
