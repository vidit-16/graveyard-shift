import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { shortHash } from '../scout/batches.js';
import type { Runner } from '../scout/runner.js';
import { commitPattern } from '../scout/setup.js';
import { verifierChecks } from '../verifier/index.js';
import type { Combined } from './combine.js';
import type { Remote } from './remote.js';

export function headFor(night: string, file: string): string {
  const functionName = posix.basename(posix.dirname(file));
  const simple = file === `src/${functionName}/index.ts` && /^[\w-]+$/.test(functionName);
  const name = simple ? functionName : `file.${shortHash(file)}`;
  return `graveyard-shift/${night}/${name}`;
}

export const prTitle = (file: string) => `Add regression tests for ${file}.`;

export const shipAuthor = { name: 'Regression Tests', email: 'regression-tests@example.invalid' };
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

export function prBody(combined: Combined, ledgerHash: string, mode: 'local' | 'github') {
  const code = (text: string) => {
    const fence = '`'.repeat(1 + Math.max(0, ...[...text.matchAll(/`+/g)].map(([ticks]) => ticks.length)));
    return `${fence} ${JSON.stringify(text)} ${fence}`;
  };
  const survivors = combined.claims.map(({ file, line, endLine, originalLine, mutatedLine }) =>
    `- ${code(file)}, ${line === endLine ? `line ${String(line)}` : `lines ${String(line)}–${String(endLine)}`}\n` +
    `  - Original: ${code(originalLine)}\n  - Mutated: ${code(mutatedLine)}`);
  const checks = Object.values(verifierChecks).map((check) => `- Passed: ${check}`);
  const dropped = combined.dropped.map(({ key, reason }) => `- ${key}: ${reason.replace(/\s+/g, ' ')}`);
  return [`These regression tests catch the following mutations.`, ...survivors, '', 'Verification results:', ...checks, '',
    mode === 'local' ? 'SonarQube was not run in local mode.' : 'SonarQube results will be reported by the gate label.',
    '', `Proof ledger hash: ${ledgerHash}.`, ...(dropped.length ? ['', 'Dropped patches:', ...dropped] : [])].join('\n');
}
