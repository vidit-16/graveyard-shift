import { oneLine } from '../scout/log.js';
import type { Facts } from './facts.js';

type Hole = Facts['holes'][number];

export function mutationSpan({ original, mutation, line, column, endLine, endColumn, replacement }: Hole) {
  const source = original.split(/\r?\n/, 1)[0] ?? '';
  if (column !== undefined && line !== undefined && endLine !== undefined && endColumn !== undefined) {
    const lines = original.split(/\r?\n/);
    const row = endLine - line;
    const last = lines[row];
    const start = column - 1;
    const end = row === 0 ? endColumn - 1 : source.length;
    if (last !== undefined && start >= 0 && start <= source.length && end >= start && end <= source.length) {
      const before = lines.slice(0, row).map((text, i) => i === 0 ? text.slice(start) : text);
      before.push(last.slice(row === 0 ? start : 0, endColumn - 1));
      const prefix = source.slice(0, start);
      const suffix = last.slice(endColumn - 1);
      if (mutation.startsWith(prefix) && mutation.endsWith(suffix) && prefix.length + suffix.length <= mutation.length) {
        return { source, start, end, before: before.join('\n'), after: replacement ?? mutation.slice(prefix.length, mutation.length - suffix.length) };
      }
      if (replacement !== undefined) return { source, start, end, before: before.join('\n'), after: replacement };
      // An older report can have an excerpt that does not align with its coordinates.
      return { source, start, end, before: original.trim(), after: mutation.trim() };
    }
  }
  if (source !== original || mutation.includes('\n')) return { source, start: 0, end: source.length, before: original.trim(), after: mutation.trim() };
  let start = 0;
  let end = source.length;
  let tail = mutation.length;
  while (start < end && source[start] === mutation[start]) start++;
  while (end > start && tail > start && source[end - 1] === mutation[tail - 1]) { end--; tail--; }
  // A change inside a token is clearer with both whole tokens, not just the differing letter or digit.
  if (/[\w$]/.test(source[start] ?? '') || /[\w$]/.test(mutation[start] ?? '')) {
    while (start > 0 && /[\w$]/.test(source[start - 1] ?? '')) start--;
    while (/[\w$]/.test(source[end] ?? '') && /[\w$]/.test(mutation[tail] ?? '')) { end++; tail++; }
  }
  let from = start;
  let to = end;
  let replacementEnd = tail;
  // Diff only the changed characters for highlighting; use the entire operator in the explanation.
  if (/^[<>=!?]+$/.test(source.slice(from, to) + mutation.slice(from, replacementEnd))) {
    while (from > 0 && /[<>=!?]/.test(source[from - 1] ?? '')) from--;
    while (/[<>=!?]/.test(source[to] ?? '') && /[<>=!?]/.test(mutation[replacementEnd] ?? '')) { to++; replacementEnd++; }
  }
  return { source, start, end, before: source.slice(from, to), after: replacement ?? mutation.slice(from, replacementEnd) };
}

export function mutationSentence(hole: Hole, name: string, location = '', prose = (text: string) => text) {
  const title = oneLine(hole.testTitle ?? '');
  if (/^preserves the date extension when the amount is NaN[.!]?$/i.test(title)) {
    return prose(`With this change in ${name}${location}, an invalid amount would no longer return an invalid date of the requested date type.`);
  }
  if (title) return prose(`Caught by the test “${title}”${location}.`);
  // Older records did not always save test names. Don't guess the visible result from an operator alone.
  return prose(`A shipped test catches this change in ${name}${location}; the test name was not recorded.`);
}
