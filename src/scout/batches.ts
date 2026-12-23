import { createHash } from 'node:crypto';
import { globSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function matchingFiles(packageDir: string, patterns: readonly string[]): string[] {
  const include = patterns.filter((pattern) => !pattern.startsWith('!'));
  const exclude = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
  return globSync(include, { cwd: packageDir, exclude })
    .filter((file) => statSync(join(packageDir, file)).isFile())
    .map((file) => file.split(sep).join('/'));
}

/** On Windows, cmd.exe allows 8,191 characters for a whole command. */
export const maxListLength = 6000;

/** Split a list so that each part, joined with a one-character separator, stays under the limit. */
export function splitToFit(items: readonly string[], limit = maxListLength): string[][] {
  const groups: string[][] = [];
  let length = 0;
  for (const item of items) {
    const group = groups.at(-1);
    if (group && length + 1 + item.length < limit) {
      group.push(item);
      length += 1 + item.length;
    } else {
      groups.push([item]);
      length = item.length;
    }
  }
  return groups;
}

export interface Batch {
  id: string;
  files: string[];
}

export function makeBatches(files: readonly string[]): Batch[] {
  // Preserve the default UTF-16 code-unit order used by existing journal IDs.
  const sorted = [...new Set(files)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const batches: Batch[] = [];
  for (let index = 0; index < sorted.length; index += 15) {
    const group = sorted.slice(index, index + 15);
    if (group.some((file) => file.includes(','))) {
      throw new Error('A mutation path contains a comma and cannot be passed to Stryker.');
    }
    // Old batch results truncated multi-line excerpts and cannot populate the new summary.
    // Parts of a group that is too long share its number, so the IDs of later batches stay the same.
    for (const part of splitToFit(group)) {
      batches.push({ id: `batch:${String(index / 15 + 1)}:${shortHash(JSON.stringify({ schema: 2, files: part }))}`, files: part });
    }
  }
  return batches;
}
