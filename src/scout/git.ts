import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

export type Git = (args: string[], cwd: string, fullStdout?: boolean) => Promise<string>;

const noConversion = ['-c', 'core.autocrlf=false'];

export async function resetSource(git: Git, packageDir: string): Promise<void> {
  await git([...noConversion, 'checkout', '--', 'src'], packageDir);
  await git(['clean', '-fd', '--', 'src'], packageDir);
}

/** Rewrite CRLF-only checkout differences in clones created before Scout set core.autocrlf. */
export async function normalizeCheckout(git: Git, worktree: string): Promise<void> {
  const localConfig = await git(['config', '--local', '--null', '--list'], worktree);
  if (localConfig.split('\0').includes('core.autocrlf\nfalse')) return;

  // Compare as LF to distinguish real changes (including installed dependency metadata) from CRLF.
  const modified = await git(['-c', 'core.autocrlf=input', 'diff', '--no-ext-diff', '--name-only', '-z', '--'], worktree, true);
  const edited = new Set(modified.split('\0'));
  const endings = await git(['ls-files', '--eol', '-z'], worktree, true);
  const staging = join(worktree, '.git', 'scout-line-endings');
  rmSync(staging, { recursive: true, force: true });
  try {
    let paths: string[] = [];
    let length = 0;
    const rewrite = async () => {
      // A checkout to the ordinary path can skip files with a matching cached stat.
      // Stage Git's LF checkout separately and replace each file atomically.
      mkdirSync(staging, { recursive: true });
      await git([...noConversion, 'checkout-index', `--prefix=${staging}${sep}`, '--', ...paths], worktree);
      for (const path of paths) renameSync(join(staging, path), join(worktree, path));
      paths = [];
      length = 0;
    };
    for (const entry of endings.split('\0')) {
      const path = /^i\/lf\s+w\/(?:crlf|mixed)\s+[^\t]*\t([\s\S]+)$/.exec(entry)?.[1];
      if (!path || edited.has(path)) continue;
      // Keep command lines well below the Windows limit, even for large worktrees.
      if (paths.length && length + path.length > 8000) await rewrite();
      paths.push(path);
      length += path.length + 3;
    }
    if (paths.length) await rewrite();
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  // Record migration only after all rewrites finish so an interrupted reset can be retried.
  await git(['config', '--local', 'core.autocrlf', 'false'], worktree);
}
