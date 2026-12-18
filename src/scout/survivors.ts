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

export function survivorKey({ file, line, column, mutatorName, replacement }: Survivor): string {
  return `${file}:${String(line)}:${String(column)}:${mutatorName}:${shortHash(replacement)}`;
}

function beforeLineBreak(text: string): string {
  return text.slice(0, text.search(/\r?\n|$/));
}

export function parseSurvivors(json: string): Survivor[] {
  const report = JSON.parse(json) as MutationReport;
  return Object.entries(report.files).flatMap(([file, { source, mutants }]) => {
    const lines = source.split(/\r?\n/);
    const survivors: Survivor[] = [];
    for (const { status, location: { start, end }, mutatorName, replacement } of mutants) {
      if (status !== 'Survived' && status !== 'NoCoverage') continue;
      const originalLine = lines[start.line - 1];
      const lastLine = lines[end.line - 1];
      if (originalLine === undefined || lastLine === undefined) {
        throw new Error(`Missing source lines for ${file}:${String(start.line)}:${String(start.column)}.`);
      }
      const changed = originalLine.slice(0, start.column - 1) + replacement + lastLine.slice(end.column - 1);
      survivors.push({
        file: file.replaceAll('\\', '/'), line: start.line, column: start.column,
        endLine: end.line, endColumn: end.column,
        mutatorName, replacement, originalLine, mutatedLine: beforeLineBreak(changed), status,
      });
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
