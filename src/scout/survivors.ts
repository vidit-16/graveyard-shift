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
