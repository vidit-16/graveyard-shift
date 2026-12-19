import { diffProblem, importNames, importsMore, namedImportParts } from '../verifier/diff.js';

export class PatchProblem extends Error {}
type Edit = { at: number; lines: string[]; kind: 'insert' | 'import' };

function invalid(): never {
  throw new PatchProblem('The patch does not match the scanned test file.');
}

function patchPath(prefix: string, path: string) {
  const raw = `${prefix}/${path}`;
  // Git quotes uncommon whitespace and non-ASCII bytes in paths by default.
  const quoted = [...Buffer.from(raw)].map((byte) => byte === 34 ? '\\"' : byte === 92 ? '\\\\'
    : byte === 9 ? '\\t' : byte === 10 ? '\\n' : byte === 13 ? '\\r' : byte < 32 || byte >= 127 ? `\\${byte.toString(8).padStart(3, '0')}`
      : String.fromCharCode(byte)).join('');
  return [raw, `"${quoted}"`];
}

function changedLines(edits: Edit[], base: readonly string[], at: number, removed: string[], inserted: string[]) {
  let block: string[] = [];
  const flush = () => {
    if (block.length) edits.push({ at, lines: block, kind: 'insert' });
    block = [];
  };
  for (const line of inserted) {
    const before = removed[0];
    if (before === undefined || !importsMore(before, line)) { block.push(line); continue; }
    if (base[at] !== before) invalid();
    flush();
    edits.push({ at: at++, lines: [line], kind: 'import' });
    removed.shift();
  }
  flush();
  if (removed.length) invalid();
}

export function patchEdits(base: readonly string[], path: string, patch: string): Edit[] {
  const problem = diffProblem(patch);
  if (problem) throw new PatchProblem(problem);
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const start = lines.findIndex((line) => line.startsWith('@@ '));
  const header = lines.slice(0, start);
  const from = header.at(-2)?.slice(4).replace(/\t$/, '') ?? '';
  const to = header.at(-1)?.slice(4).replace(/\t$/, '') ?? '';
  if (start < 0 || header.filter((line) => line.startsWith('diff --git ')).length !== 1 ||
      !header.at(-2)?.startsWith('--- ') || !header.at(-1)?.startsWith('+++ ') ||
      !patchPath('a', path).includes(from) || !patchPath('b', path).includes(to)) {
    throw new PatchProblem(`Expected a text patch to only ${path}.`);
  }
  const edits: Edit[] = [];
  let previousEnd = 0;
  let delta = 0;
  for (let i = start; i < lines.length;) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i++] ?? '');
    if (!match) invalid();
    const oldCount = Number(match[2] ?? 1);
    let newCount = Number(match[4] ?? 1);
    let at = Number(match[1]) - (oldCount ? 1 : 0);
    const end = at + oldCount;
    if (at < previousEnd || end > base.length || Number(match[3]) - (newCount ? 1 : 0) !== at + delta) invalid();
    delta += newCount - oldCount;
    previousEnd = end;
    while (i < lines.length && !lines[i]?.startsWith('@@ ')) {
      const line = lines[i] ?? '';
      if (line.startsWith(' ')) {
        if (base[at++] !== line.slice(1)) invalid();
        i++;
        newCount--;
      } else if (line === '\\ No newline at end of file') i++;
      else {
        const removed: string[] = [];
        const inserted: string[] = [];
        const first = at;
        while (i < lines.length) {
          const change = lines[i] ?? '';
          if (change.startsWith('-')) {
            const before = change.slice(1);
            if (base[at++] !== before) invalid();
            removed.push(before);
          } else if (change.startsWith('+')) inserted.push(change.slice(1));
          else if (change !== '\\ No newline at end of file') break;
          i++;
        }
        if (!removed.length && !inserted.length) invalid();
        changedLines(edits, base, first, removed, inserted);
        newCount -= inserted.length;
      }
    }
    if (at !== end || newCount !== 0) invalid();
  }
  for (const [i, edit] of edits.entries()) {
    if (edit.kind !== 'insert') continue;
    // Git can align the new test's closing line with the old test's closing line.
    // Rotate the insertion past shared context rather than inserting inside the old test.
    const limit = edits[i + 1]?.at ?? base.length;
    while (edit.at < limit && edit.lines[0] === base[edit.at]) {
      const shared = edit.lines.shift();
      if (shared === undefined) break;
      edit.lines.push(shared);
      edit.at++;
    }
  }
  return edits;
}

function mergeImports(base: string, replacements: readonly string[]) {
  if (replacements.length === 1) return replacements[0] ?? base;
  const parts = namedImportParts(base);
  if (!parts) invalid();
  const existing = importNames(parts.list);
  const placed = new Set(existing);
  const additions = Array.from({ length: existing.length + 1 }, () => [] as string[]);
  for (const line of replacements) {
    let gap = 0;
    for (const name of importNames(namedImportParts(line)?.list ?? '')) {
      if (name === existing[gap]) gap++;
      else if (!placed.has(name)) {
        additions[gap]?.push(name);
        placed.add(name);
      }
    }
  }
  // Keep the file's existing specifiers in order and sort additions within each gap.
  const names = additions.flatMap((list, at) => [...list.sort((a, b) => a < b ? -1 : a > b ? 1 : 0), ...existing.slice(at, at + 1)]);
  const left = parts.list.slice(0, parts.list.length - parts.list.trimStart().length);
  const content = parts.list.trimEnd();
  const right = parts.list.slice(content.length);
  const comma = parts.list.includes(',') && !/,\s/.test(parts.list) ? ',' : ', ';
  return `${parts.prefix}{${left}${names.join(comma)}${content.endsWith(',') ? ',' : ''}${right}}${parts.suffix}`;
}

export function applyEdits(base: readonly string[], edits: readonly Edit[]): string[] {
  const inserts = new Map<number, Map<string, string[]>>();
  const imports = new Map<number, Set<string>>();
  for (const { at, lines, kind } of edits) {
    if (kind === 'insert') {
      const blocks = inserts.get(at) ?? new Map<string, string[]>();
      blocks.set(lines.join('\n'), lines);
      inserts.set(at, blocks);
    } else if (lines[0] !== undefined) {
      const replacements = imports.get(at) ?? new Set<string>();
      replacements.add(lines[0]);
      imports.set(at, replacements);
    }
  }
  return [...base.flatMap((line, at) => [
    ...[...(inserts.get(at)?.values() ?? [])].flat(),
    imports.has(at) ? mergeImports(line, [...imports.get(at) ?? []]) : line,
  ]), ...[...(inserts.get(base.length)?.values() ?? [])].flat()];
}
