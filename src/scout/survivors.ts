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

export function survivorKey({ file, line, column, endLine, endColumn, mutatorName, replacement }:
  Pick<Survivor, 'file' | 'line' | 'column' | 'endLine' | 'endColumn' | 'mutatorName' | 'replacement'>): string {
  return `${file}:${String(line)}:${String(column)}:${String(endLine)}:${String(endColumn)}:${mutatorName}:${shortHash(replacement)}`;
}

const characters = new Intl.Segmenter();

export function survivorLabels(survivors: readonly Survivor[], showShortReplacement = false) {
  const items = new Map(survivors.map((item) => [survivorKey(item), item]));
  const base = (key: string) => {
    const [file = '?', line = '?', column = '?'] = key.split(':');
    const dir = posix.dirname(file);
    return `${dir === '.' ? posix.basename(file) : posix.basename(dir)} ${line}:${column}`;
  };
  const counts = new Map<string, number>();
  for (const key of items.keys()) {
    const label = base(key);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  const used = new Set<string>();
  // Order ties by key so the suffix is independent of scan order or which claims ship first.
  for (const [key, item] of [...items].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const label = base(key);
    const changed = Array.from(characters.segment(oneLine(item.replacement) || '(deleted)'), ({ segment }) => segment);
    if (counts.get(label) === 1 && (!showShortReplacement || changed.length > 17)) continue;
    // Leave three of the 20 characters for the arrow and its surrounding spaces.
    const code = changed.length > 17 ? `${changed.slice(0, 16).join('')}…` : changed.join('');
    const candidate = `${label} → ${code}`;
    let distinct = candidate;
    for (let n = 2; used.has(distinct); n++) distinct = `${candidate} #${String(n)}`;
    used.add(distinct);
    labels.set(key, distinct);
  }
  return (key: string) => labels.get(key) ?? base(key);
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
