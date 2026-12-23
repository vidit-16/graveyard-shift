import { existsSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { makeTempDir } from '../temp-dir.js';

export type Git = (args: string[], cwd: string, fullStdout?: boolean) => Promise<string>;

const noConversion = ['-c', 'core.autocrlf=false'];

/** A Git command that was stopped midway leaves its lock files behind. */
async function removeLeftoverLocks(git: Git, worktree: string, packageDir: string) {
  const own = join(worktree, '.git');
  if (!existsSync(own)) return;
  const gitDir = (await git(['rev-parse', '--absolute-git-dir'], packageDir)).trim();
  // If the checkout is damaged, Git can find a repository around the state directory. Leave that one alone.
  if (!existsSync(gitDir) || realpathSync.native(gitDir) !== realpathSync.native(own)) return;
  for (const lock of ['index.lock', 'HEAD.lock', 'config.lock']) rmSync(join(gitDir, lock), { force: true });
}

/** Reset one of the crew's own checkouts, while no other command is using it. */
export async function resetPackage(git: Git, worktree: string, packageDir: string, srcOnly = false): Promise<void> {
  await removeLeftoverLocks(git, worktree, packageDir);
  if (srcOnly) {
    await git([...noConversion, 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'src'], packageDir);
  } else {
    await git([...noConversion, 'checkout', '--', '.'], packageDir);
  }
  await git(['clean', srcOnly ? '-fdx' : '-fd', '--', 'src'], packageDir);
  const setupFiles = await git(['ls-files', '--others', '-z', '--', ':(glob)stryker-setup-*.js'], packageDir, true);
  for (const file of setupFiles.split('\0')) {
    if (/^stryker-setup-\d+\.js$/.test(file)) rmSync(join(packageDir, file), { force: true });
  }
}

/** Git separates the padded EOL fields from the raw (-z) filename with a tab. */
export function lineEndingRewritePath(entry: string): string | undefined {
  const tab = entry.indexOf('\t');
  if (tab < 0 || tab === entry.length - 1) return undefined;
  const [index, worktree] = entry.slice(0, tab).split(' ').filter(Boolean);
  if (index !== 'i/lf' || (worktree !== 'w/crlf' && worktree !== 'w/mixed')) return undefined;
  return entry.slice(tab + 1);
}

/** Rewrite CRLF-only checkout differences in clones created before Scout set core.autocrlf. */
export async function normalizeCheckout(git: Git, worktree: string): Promise<void> {
  const localConfig = await git(['config', '--local', '--null', '--list'], worktree);
  if (localConfig.split('\0').includes('core.autocrlf\nfalse')) return;

  // Compare as LF to distinguish real changes (including installed dependency metadata) from CRLF.
  const modified = await git(['-c', 'core.autocrlf=input', 'diff', '--no-ext-diff', '--name-only', '-z', '--'], worktree, true);
  const edited = new Set(modified.split('\0'));
  const endings = await git(['ls-files', '--eol', '-z'], worktree, true);
  let staging: ReturnType<typeof makeTempDir> | undefined;
  try {
    let paths: string[] = [];
    let length = 0;
    const rewrite = async () => {
      // A checkout to the ordinary path can skip files with a matching cached stat.
      // Stage Git's LF checkout separately and replace each file atomically.
      staging ??= makeTempDir(join(worktree, '.git', 'scout-line-endings-'));
      await git([...noConversion, 'checkout-index', `--prefix=${staging.path}${sep}`, '--', ...paths], worktree);
      for (const path of paths) renameSync(join(staging.path, path), join(worktree, path));
      paths = [];
      length = 0;
    };
    for (const entry of endings.split('\0')) {
      const path = lineEndingRewritePath(entry);
      if (!path || edited.has(path)) continue;
      // Keep command lines well below the Windows limit, even for large worktrees.
      if (paths.length && length + path.length > 8000) await rewrite();
      paths.push(path);
      length += path.length + 3;
    }
    if (paths.length) await rewrite();
  } finally {
    await staging?.cleanup();
  }
  // Record migration only after all rewrites finish so an interrupted reset can be retried.
  await git(['config', '--local', 'core.autocrlf', 'false'], worktree);
}
