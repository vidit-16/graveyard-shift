import { copyFileSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Git } from './git.js';

export function unsafeFilePart(part: string) {
  const name = part.toLowerCase();
  return !name || ['.', '..', '.git', '.tirion', 'node_modules', '.graveyard-reference'].includes(name) || name.startsWith('.env') ||
    (process.platform === 'win32' && (/[\\:]/.test(part) || /[. ]$/.test(part)));
}

export async function trackedFiles(git: Git, worktree: string, paths: string[] = []) {
  const tree = await git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD', ...(paths.length ? ['--', ...paths] : [])], worktree, true);
  const root = resolve(worktree);
  const directories = new Map([[root, true]]);
  function isDirectory(path: string): boolean {
    const known = directories.get(path);
    if (known !== undefined) return known;
    const exists = isDirectory(dirname(path)) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
    directories.set(path, exists);
    return exists;
  }
  return tree.split('\0').flatMap((entry) => {
    // Git can materialize a tracked symlink as a plain file on Windows.
    if (!/^100(?:644|755) blob [0-9a-f]+\t/.test(entry)) return [];
    const path = entry.slice(entry.indexOf('\t') + 1);
    const parts = path.split('/');
    if (parts.some(unsafeFilePart)) return [];
    const source = join(root, ...parts);
    // Never follow links or junctions replacing a tracked directory or file.
    return isDirectory(dirname(source)) && lstatSync(source, { throwIfNoEntry: false })?.isFile() ? [{ path, source }] : [];
  });
}

export function copyTrackedFile(source: string, destination: string) {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

export async function copyTrackedFiles(git: Git, worktree: string, copy: string): Promise<void> {
  for (const { path, source } of await trackedFiles(git, worktree)) copyTrackedFile(source, join(copy, path));
}
