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

function effect(hole: Hole, before: string, after: string, name: string) {
  const swap = (from: string, to: string) => before === from && after === to;
  if (swap('<', '<=') || swap('>', '>=') || swap('<=', '<') || swap('>=', '>')) {
    const direction = before.startsWith('<') ? 'before' : 'after';
    if (name === (direction === 'before' ? 'isBefore' : 'isAfter')) {
      return `${name} would ${after.length === 1 ? 'no longer ' : ''}treat equal dates as ${direction}`;
    }
    return `the comparison would ${after.length === 1 ? 'exclude' : 'include'} equal values`;
  }
  if (swap('===', '!==') || swap('!==', '===') || swap('==', '!=') || swap('!=', '==')) return 'the check would be reversed';
  for (const [from, to, meaning] of [['+', '-', 'subtract instead of add'], ['-', '+', 'add instead of subtract'],
    ['*', '/', 'divide instead of multiply'], ['/', '*', 'multiply instead of divide']] as const) {
    const binary = /^([\w$.]+\s*)([+*/-])(\s*[\w$.]+)$/.exec(before);
    if (swap(from, to) || (binary?.[1] && binary[2] === from && binary[3] && after === `${binary[1]}${to}${binary[3]}`)) {
      return `the expression would ${meaning}`;
    }
  }
  if (hole.mutator === 'ConditionalExpression' && (after === 'true' || after === 'false')) {
    return `the condition would ${after === 'true' ? 'always' : 'never'} pass`;
  }
  const atom = /(?:[\w$.]+|"[^"\r\n]*"|'[^'\r\n]*')/.source;
  const defaulted = new RegExp(`(?<![\\w$.])([\\w$.]+)\\s*\\?\\?\\s*(${atom})(?=\\s*(?:[;,)\\]}]|$))`).exec(hole.original);
  if (defaulted?.[1] && defaulted[2]) {
    const [, leftSide, oldDefault] = defaulted;
    const expression = defaulted[0];
    const prefix = hole.original.slice(0, defaulted.index);
    const suffix = hole.original.slice(defaulted.index + expression.length);
    if (hole.mutation.startsWith(prefix) && hole.mutation.endsWith(suffix)) {
      const changed = hole.mutation.slice(prefix.length, hole.mutation.length - suffix.length).trim();
      const fallback = new RegExp(`^([\\w$.]+)\\s*\\?\\?\\s*(${atom})$`).exec(changed);
      if (changed === leftSide || (fallback && fallback[1] === leftSide && fallback[2] !== oldDefault)) {
        return `a missing ${leftSide} would no longer default to ${oldDefault}`;
      }
    }
  }
  for (const optional of hole.original.matchAll(/\b([\w$.]+)\?\.(?=[\w$[(])/g)) {
    if (!optional[1]) continue;
    const prefix = hole.original.slice(0, optional.index);
    const suffix = hole.original.slice(optional.index + optional[0].length);
    if (hole.mutation === `${prefix}${optional[1]}${/^[[(]/.test(suffix) ? '' : '.'}${suffix}`) {
      return `the access would crash when ${optional[1]} is missing`;
    }
  }
  const returned = /\breturn\s+(true|false|null|-?\d+(?:\.\d+)?|"[^"\r\n]*"|'[^'\r\n]*')\s*(?:;|$)/;
  const oldLiteral = returned.exec(hole.original)?.[1];
  const newLiteral = returned.exec(hole.mutation)?.[1];
  if (oldLiteral && newLiteral && oldLiteral !== newLiteral && hole.original.replace(returned, 'return <literal>') === hole.mutation.replace(returned, 'return <literal>')) {
    return `${name} would return ${newLiteral} instead of ${oldLiteral}`;
  }
  return null;
}

export function markdownCode(text: string): string {
  const ticks = '`'.repeat(1 + Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length)));
  const padding = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && text.trim()) ? ' ' : '';
  return `${ticks}${padding}${text}${padding}${ticks}`;
}

export function mutationSentence(hole: Hole, name: string, location = '',
  { prose, code } = { prose: (text: string) => text, code: markdownCode }) {
  const { before, after } = mutationSpan(hole);
  const consequence = effect(hole, before.trim(), after.trim(), name);
  const change = !before ? `the code gained ${code(after)}` : !after ? `${code(before)} were removed` : `${code(before)} became ${code(after)}`;
  const where = prose(consequence?.startsWith(`${name} would `) ? location : ` in ${name}${location}`);
  if (consequence) return `If ${change}${where}, ${prose(consequence)}. A test now fails.`;
  return `If ${change}${where}, a test now fails.`;
}
