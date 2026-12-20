import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Git } from './git.js';
import { copyTrackedFile, trackedFiles, unsafeFilePart } from './tracked.js';

const folder = '.graveyard-reference';
const readme = 'README.md';
const notice = '# Read-only reference packages\n\nGraveyard Shift generated these copies from Git-tracked files for this call. Do not edit or ship them.\n';
const remove = (path: string) => { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); };

export function cleanInterruptedReferences(cwd: string) {
  const root = join(cwd, folder);
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return;
  const marker = join(root, readme);
  if (!stat.isDirectory() || !lstatSync(marker, { throwIfNoEntry: false })?.isFile() || readFileSync(marker, 'utf8') !== notice) {
    throw new Error('The .graveyard-reference folder already exists and is not a generated copy.');
  }
  remove(root);
}

function readOnly(path: string) {
  try { chmodSync(path, 0o444); }
  catch (error) {
    if (!['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export function referenceCopies(git: Git, worktree: string, packages?: readonly string[]) {
  if (!packages?.length) return undefined;
  return async (cwd: string) => {
    const paths = [...new Set(packages)];
    if (paths.some((path) => path.split('/').some(unsafeFilePart) || path.includes('\\') || path.includes(':'))) {
      throw new Error('Reference package paths must be relative to the repository root.');
    }
    const files = await trackedFiles(git, worktree, paths.map((path) => `:(literal)${path}`));
    const manifests = paths.flatMap((path) => {
      const manifest = files.find((file) => file.path === `${path}/package.json`);
      return manifest ? [{ path, manifest }] : []; // Older pinned commits may not contain the packages.
    });
    if (!manifests.length) return () => {};
    const root = join(cwd, folder);
    const names = new Set<string>();
    mkdirSync(root); // Never overwrite an existing folder or follow a link.
    try {
      writeFileSync(join(root, readme), notice);
      readOnly(join(root, readme));
      for (const { path, manifest } of manifests) {
        const { name } = JSON.parse(readFileSync(manifest.source, 'utf8')) as { name?: unknown };
        if (typeof name !== 'string' || !/^(?:@[a-z\d_-][\w.-]*\/)?[a-z\d_-][\w.-]*$/i.test(name) ||
            name.split('/').some(unsafeFilePart) || names.has(name.toLowerCase()) || name.toLowerCase() === readme.toLowerCase()) {
          throw new Error('Invalid or duplicate reference package name.');
        }
        names.add(name.toLowerCase());
        for (const file of files) {
          if (!file.path.startsWith(`${path}/`)) continue;
          const destination = join(root, name, file.path.slice(path.length + 1));
          copyTrackedFile(file.source, destination);
          readOnly(destination);
        }
      }
    } catch (error) {
      remove(root);
      throw error;
    }
    return () => { remove(root); };
  };
}
