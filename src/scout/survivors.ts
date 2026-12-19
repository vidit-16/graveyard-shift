import { posix } from 'node:path';
import { oneLine } from './log.js';
import { shortHash } from './batches.js';

type Position = { line: number; column: number };
type Mutation = {
  location: { start: Position; end: Position };
  mutatorName: string;
  replacement: string;
  status: string;
};
export type MutationReport = { files: Record<string, { source: string; mutants: Mutation[] }> };

export type Survivor = {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  mutatorName: string;
  replacement: string;
  originalLine: string;
  mutatedLine: string;
  status: 'Survived' | 'NoCoverage';
};

export function survivorKey({ file, line, column, endLine, endColumn, mutatorName, replacement }: Survivor): string {
  return `${file}:${String(line)}:${String(column)}:${String(endLine)}:${String(endColumn)}:${mutatorName}:${shortHash(replacement)}`;
}

export function survivorLabels(survivors: readonly Survivor[], keys: readonly string[] = []) {
  const items = new Map(survivors.map((item) => [survivorKey(item), item]));
  const parts = (key: string) => {
    const [file = '?', line = '?', column = '?', endLine, endColumn, mutator, hash] = key.split(':');
    const dir = posix.dirname(file);
    return { file, base: `${dir === '.' ? posix.basename(file) : posix.basename(dir)} line ${line}:${column}`,
      end: endLine && endColumn ? `${endLine}:${endColumn}` : undefined, mutator: mutator ?? endLine, hash: hash ?? endColumn };
  };
  const counts = new Map<string, number>();
  const all = new Set([...items.keys(), ...keys]);
  for (const key of all) {
    const { base } = parts(key);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const descriptions = new Map<string, string>();
  const duplicates = new Map<string, number>();
  for (const key of all) {
    const { base, end, mutator } = parts(key);
    if ((counts.get(base) ?? 0) < 2) continue;
    const item = items.get(key);
    const replacement = item ? oneLine(JSON.stringify(item.replacement)).slice(0, 28) : null;
    const description = `${base} (${mutator ?? 'mutation'}${replacement ? ` → ${replacement}` : ''}${end ? `, to ${end}` : ''}`;
    descriptions.set(key, description);
    duplicates.set(description, (duplicates.get(description) ?? 0) + 1);
  }
  return (key: string) => {
    const description = descriptions.get(key);
    const { base, file, hash } = parts(key);
    if (!description) return base;
    return `${description}${(duplicates.get(description) ?? 0) > 1 ? `, ${file}${hash ? ` #${hash}` : ''}` : ''})`;
  };
}

export function mutationExcerpt(lines: readonly string[], { file, line, column, endLine, endColumn, replacement }:
  Pick<Survivor, 'file' | 'line' | 'column' | 'endLine' | 'endColumn' | 'replacement'>) {
  const first = lines[line - 1];
  const last = lines[endLine - 1];
  if (first === undefined || last === undefined) {
    throw new Error(`Missing source lines for ${file}:${String(line)}:${String(column)}.`);
  }
  return {
    originalLine: lines.slice(line - 1, endLine).join('\n'),
    mutatedLine: first.slice(0, column - 1) + replacement.replaceAll('\r\n', '\n') + last.slice(endColumn - 1),
  };
}

export function parseSurvivors(json: string): Survivor[] {
  const report = JSON.parse(json) as MutationReport;
  return Object.entries(report.files).flatMap(([file, { source, mutants }]) => {
    const lines = source.split(/\r?\n/);
    const survivors: Survivor[] = [];
    for (const { status, location: { start, end }, mutatorName, replacement } of mutants) {
      if (status !== 'Survived' && status !== 'NoCoverage') continue;
      const range = { file: file.replaceAll('\\', '/'), line: start.line, column: start.column,
        endLine: end.line, endColumn: end.column, replacement };
      survivors.push({ ...range, ...mutationExcerpt(lines, range), mutatorName, status });
    }
    return survivors;
  });
}

export function summarizeSurvivors(survivors: readonly Survivor[]): (Survivor & { key: string })[] {
  return survivors.map((survivor) => ({ ...survivor, key: survivorKey(survivor) })).sort((left, right) => {
    if (left.file !== right.file) return left.file < right.file ? -1 : 1;
    return left.line - right.line || left.column - right.column || left.key.localeCompare(right.key, 'en');
  });
}
