import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { shortHash } from '../scout/batches.js';
import type { Runner } from '../scout/runner.js';
import { commitPattern } from '../scout/setup.js';
import { survivorKey, survivorLabels } from '../scout/survivors.js';
import type { Combined } from './combine.js';
import type { Remote } from './remote.js';

export function addedLines(patch: string): number {
  let inHunk = false;
  let count = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && line.startsWith('+')) count++;
  }
  return count;
}

export function fileLabel(file: string) {
  const directory = posix.dirname(file);
  return directory === '.' ? posix.basename(file) : posix.basename(directory);
}

export function headFor(night: string, file: string, batch: number): string {
  const functionName = fileLabel(file);
  const simple = file === `src/${functionName}/index.ts` && /^[\w-]+$/.test(functionName);
  const name = simple ? functionName : `file.${shortHash(file)}`;
  return `graveyard-shift/${night}/${name}${batch === 1 ? '' : `-${String(batch)}`}`;
}

export const prTitle = (file: string) => `Add tests for ${fileLabel(file)}`;

export const shipAuthor = { name: 'Graveyard Shift', email: 'regression-tests@example.invalid' };
export type CommitMetadata = { author: typeof shipAuthor; date: string; message: string };

export async function reproducibleCommit(runner: Runner, worktree: string, path: string, parent: string, metadata: CommitMetadata) {
  const dir = mkdtempSync(join(tmpdir(), 'gs-index-'));
  const { author, date, message } = metadata;
  const env = { GIT_INDEX_FILE: join(dir, 'index'), GIT_AUTHOR_NAME: author.name, GIT_COMMITTER_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_EMAIL: author.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const git = (args: string[]) => runner.run({ command: 'git', args, cwd: worktree, env });
  try {
    await git(['read-tree', parent]);
    await git(['add', '--', path]);
    const tree = (await git(['write-tree'])).trim();
    if (!commitPattern.test(tree)) throw new Error('Git did not return a tree ID.');
    const sha = (await git(['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', parent, '-m', message])).trim();
    if (!commitPattern.test(sha)) throw new Error('Git did not return a commit ID.');
    return sha;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function publishBranch(remote: Remote, head: string, sha: string, previous: string | null = null) {
  const current = await remote.branch(head);
  if (current === sha) return null;
  if (current !== previous) return `Conflicting branch ${head}: expected ${previous ?? 'no branch'}, found ${current ?? 'no branch'}.`;
  await remote.push(head, sha);
  return null;
}

export function prBody(combined: Combined, ledgerHash: string, mode: 'local' | 'github', labels?: Record<string, string>) {
  const fenceFor = (text: string, min: number) => {
    let length = min;
    for (const [ticks] of text.matchAll(/`+/g)) length = Math.max(length, ticks.length + 1);
    return '`'.repeat(length);
  };
  const labelFor = survivorLabels(combined.claims);
  const survivors = combined.claims.map((claim) => {
    const { file, originalLine, mutatedLine } = claim;
    const key = survivorKey(claim);
    const label = labels?.[key] ?? labelFor(key);
    const labelFence = fenceFor(label, 1);
    const inline = fenceFor(file, 1);
    const diff = [...originalLine.split('\n').map((text) => `- ${text}`), ...mutatedLine.split('\n').map((text) => `+ ${text}`)].join('\n');
    const fence = fenceFor(diff, 3);
    return `${inline} ${file} ${inline}, ${labelFence} ${label} ${labelFence}\n\n${fence}diff\n${diff}\n${fence}\n`;
  });
  const checks = ['The verifier recorded which tests passed before the changes.', 'Only the sibling test file changed.',
    'The test file passed on the original code.', 'All previously passing tests still passed, and the new tests passed too.',
    'The tests killed every listed mutation.', 'The test file passed 20 times in a row.', 'The full test suite passed.'].map((check) => `- ${check}`);
  const dropped = combined.dropped.map(({ key, reason }) => {
    const summary = reason.replace(/\s+/g, ' ').trim();
    return `- ${key}: ${summary.length > 240 ? `${summary.slice(0, 239)}…` : summary}`;
  });
  return ['This PR adds regression tests for the mutations below and changes only tests.', '', ...survivors, 'Verification:', ...checks, '',
    mode === 'local' ? 'SonarQube was not run in local mode.' : 'SonarQube results will be reported by the gate label.',
    '', `Proof ledger hash: ${ledgerHash}.`, ...(dropped.length ? ['', 'Dropped patches:', ...dropped] : [])].join('\n');
}
