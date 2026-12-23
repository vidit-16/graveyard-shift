import ts from 'typescript';
import { redactLocalPaths } from '../local-paths.js';
import { redactSignInFile } from '../tirion.js';
import { escapeHtml } from './render.js';

export const period = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;
export const inlineCode = (text: string) => `<code>${escapeHtml(text).replaceAll('`', '&#96;')}</code>`;

function operatorTokens(text: string, forWrap = false) {
  const source = ts.createSourceFile('notice.ts', text, ts.ScriptTarget.Latest, false);
  const tokens: { start: number; end: number; text: string }[] = [];
  const add = (start: number, end: number) => {
    if (end > start) tokens.push({ start, end, text: text.slice(start, end) });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) add(node.operatorToken.getStart(source), node.operatorToken.end);
    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      const length = ts.tokenToString(node.operator)?.length ?? 0;
      const start = ts.isPrefixUnaryExpression(node) ? node.getStart(source) : node.end - length;
      add(start, start + length);
    }
    if (forWrap && ts.isConditionalExpression(node)) {
      add(node.questionToken.getStart(source), node.questionToken.end);
      add(node.colonToken.getStart(source), node.colonToken.end);
    }
    if (forWrap && ts.isArrowFunction(node)) add(node.equalsGreaterThanToken.getStart(source), node.equalsGreaterThanToken.end);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return tokens;
}

export function operatorChange(original: string, mutation: string) {
  if (original === mutation) return;
  const replacements = new Map(operatorTokens(mutation).map((token) => [token.start, token]));
  for (const before of operatorTokens(original)) {
    const after = replacements.get(before.start);
    if (!after || before.text === after.text || original.slice(0, before.start) !== mutation.slice(0, after.start) ||
      original.slice(before.end) !== mutation.slice(after.end)) continue;
    const preceding = original.slice(0, before.start).split(/\r?\n/);
    const prefix = preceding.at(-1) ?? '';
    const suffix = original.slice(before.end).split(/\r?\n/, 1)[0] ?? '';
    return { prefix, before: before.text, after: after.text, suffix, lineOffset: preceding.length - 1,
      short: !/[\r\n]/.test(original + mutation) && prefix.trimStart().length + Math.max(before.text.length, after.text.length) + suffix.trimEnd().length <= 110 };
  }
}

export function noticeCode(raw: string, start: number, end: number, line?: number) {
  // Redact before splitting, so a wrap opportunity cannot interrupt a redaction match.
  const source = redactLocalPaths(redactSignInFile(raw));
  const breaks = new Set(operatorTokens(source, true).map((token) => token.end));
  for (const { index } of source.matchAll(/[.(,]/g)) breaks.add(index + 1);
  const marked = (from: number, to: number) => {
    const left = Math.max(from, start);
    const right = Math.min(to, end);
    return raw === source && left < right
      ? `${escapeHtml(source.slice(from, left))}<u>${escapeHtml(source.slice(left, right))}</u>${escapeHtml(source.slice(right, to))}`
      : escapeHtml(source.slice(from, to));
  };
  const parts: string[] = [];
  let from = source.length - source.trimStart().length;
  const piece = (to: number) => {
    if (to > from) parts.push(`<span class="notice-piece">${marked(from, to)}</span>`);
    from = to;
  };
  for (let at = from; at < source.length; at++) {
    if (source[at] === ' ' || source[at] === '\t') {
      piece(at);
      parts.push(marked(at, at + 1));
      from = at + 1;
    } else if (breaks.has(at + 1) && at + 1 < source.length) {
      piece(at + 1);
      parts.push('<wbr>');
    }
  }
  piece(source.length);
  const gutter = line === undefined ? '' : ` data-line="${String(line)}"`;
  return `<code class="notice-source" tabindex="0"${gutter}>${parts.join('')}</code>`;
}

export function tableCells(line: string) {
  const row = line.trim();
  return row.length > 1 && row.startsWith('|') && row.endsWith('|')
    ? row.slice(1, -1).split('|').map((cell) => cell.trim()) : undefined;
}

export function plainRows(text: string) {
  return text.split(/\r?\n/).map((line) => tableCells(line)?.join(', ') ?? line).join('\n');
}

export function functionHeading(text: string) {
  const html = prose(text);
  return /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(text) ? html.replace(/(?!^)(?=\p{Lu})/gu, '<wbr>') : html;
}

const storyHyphens = new Map([
  'sur-vi-vor', 'sur-vi-vors', 'pro-pos-al', 'pro-pos-als', 'dif-fer-ent', 're-viewed', 'main-tain-ers',
  'con-firmed', 'pos-si-ble', 'ac-cepted', 're-turned', 'ex-ist-ing', 're-quest', 're-quests',
].map((word) => [word.replaceAll('-', ''), word.replaceAll('-', '&shy;')]));

export function storyTypography(html: string) {
  // The lead renderer marks function names explicitly; ordinary code and links are opaque.
  const tokens = /<|&[\w#]+;|[\p{L}\p{N}_$]+/gu;
  const marked = /^<(code|span) data-story-function>$/;
  const opaque = /^<(code|a)\b/;
  const lastBracket = html.lastIndexOf('>');
  const closing = new Map(['code', 'span', 'a'].map((tag) => [tag, html.lastIndexOf(`</${tag}>`)]));
  const parts: string[] = [];
  let from = 0;
  for (let match = tokens.exec(html); match; match = tokens.exec(html)) {
    const [token] = match;
    const start = match.index;
    parts.push(html.slice(from, start));
    if (token === '<' && start < lastBracket) {
      const openEnd = html.indexOf('>', start + 1) + 1;
      const opener = html.slice(start, openEnd);
      const functionTag = marked.exec(opener)?.[1];
      const tag = functionTag ?? opaque.exec(opener)?.[1];
      // Only search for a close when success is guaranteed; then consume it.
      if (tag && (closing.get(tag) ?? -1) >= openEnd) {
        const close = `</${tag}>`;
        const end = html.indexOf(close, openEnd);
        tokens.lastIndex = end + close.length;
        const name = html.slice(openEnd, end);
        if (functionTag) {
          const broken = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)
            ? name.replace(/(?<=[\p{Ll}\d])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu, '<wbr>') : name;
          parts.push(tag === 'code' ? `<code>${broken}</code>` : broken);
        } else parts.push(html.slice(start, tokens.lastIndex));
      } else {
        tokens.lastIndex = openEnd;
        parts.push(opener);
      }
    } else parts.push(storyHyphens.get(token) ?? token);
    from = tokens.lastIndex;
  }
  return parts.join('') + html.slice(from);
}

function assertionPieces(text: string) {
  if (!text.startsWith('[') || !text.endsWith(']')) return [text];
  const pieces: string[] = [];
  let depth = 0;
  let start = 0;
  // Split only on outer list commas, keeping each comma with the preceding item.
  for (const { 0: token, index } of text.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()[\]{},]/g)) {
    if (token === '[' || token === '(' || token === '{') depth++;
    if (token === ']' || token === ')' || token === '}') depth--;
    if (depth === 1 && token === ',' && text.slice(index + 1, -1).trim()) {
      pieces.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  return [...pieces, text.slice(start)];
}

export function assertionValue(text: string) {
  const escape = (piece: string) => escapeHtml(piece).replaceAll('`', '&#96;');
  const pieces = assertionPieces(text).map((piece) => {
    const value = piece.trimStart();
    const spacing = piece.slice(0, piece.length - value.length);
    const parts = value.split(/(?<=\b\d{4}-\d{2}-\d{2}T)(?=\d{2}:\d{2})/);
    return `${escape(spacing)}<span class="assertion-piece">${parts.map((part) => `<span>${escape(part)}</span>`).join('<wbr>')}</span>`;
  });
  return `<code>${pieces.join('')}</code>`;
}

export function prose(text: string) {
  const source = plainRows(text);
  const runs = [...source.matchAll(/`+/g)];
  const next = new Map<number, number>();
  const closes = runs.map(() => undefined as number | undefined);
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (!run) continue;
    closes[i] = next.get(run[0].length);
    next.set(run[0].length, i);
  }
  let offset = 0;
  let html = '';
  let nextRun = 0;
  while (nextRun < runs.length) {
    const i = nextRun++;
    const open = runs[i];
    if (!open) continue;
    html += escapeHtml(source.slice(offset, open.index));
    offset = open.index + open[0].length;
    const closeAt = closes[i];
    const close = closeAt === undefined ? undefined : runs[closeAt];
    if (closeAt !== undefined && close && close.index > offset) {
      html += inlineCode(source.slice(offset, close.index));
      offset = close.index + close[0].length;
      nextRun = closeAt + 1;
    }
  }
  return html + escapeHtml(source.slice(offset));
}

// Only summarize a single, complete pair in a reproduced assertion. Never run or
// interpret test code, and keep ambiguous, truncated or large values in the receipt.
export function assertionValues(output: string) {
  if (output.length > 100_000) return;
  const lines = output.split(/\r?\n/);
  const markers = lines.flatMap((line, index) => /^(?:Expected:|- Expected\s*$)/.test(line) ? [index] : []);
  if (!markers.length) {
    const assertions = [...new Set(lines.flatMap((line) => {
      const match = /(?:^|: )AssertionError: (expected .+)$/.exec(line);
      return match?.[1] ? [match[1]] : [];
    }))];
    const [only] = assertions;
    if (assertions.length !== 1 || !only || only.length > 180) return;
    // A compact Vitest equality assertion is unambiguous for bare scalar values.
    const match = /^expected (-?\d+(?:\.\d+)?|true|false|null|undefined|NaN) to (?:be|deeply equal) (-?\d+(?:\.\d+)?|true|false|null|undefined|NaN)(?: \/\/ Object\.is equality)?$/.exec(only);
    if (match?.[1] && match[2]) return { expected: match[2], received: match[1] };
    return;
  }
  const [start] = markers;
  if (markers.length !== 1 || start === undefined) return;
  const expectedLine = lines[start] ?? '';
  const receivedLine = lines[start + 1] ?? '';
  const short = (value: string) => value.length > 0 && value.length <= 220 && !/[\p{Cc}\p{Cf}…]|\.{3}|\[truncated\]/iu.test(value);
  if (expectedLine.startsWith('Expected:')) {
    const previous = lines[start - 1] ?? '';
    const actual = [previous, receivedLine].filter((line) => /^(?:Received|Actual):/.test(line));
    const [line] = actual;
    if (actual.length !== 1 || line === undefined) return;
    const expected = expectedLine.slice('Expected:'.length).trim();
    const received = line.slice(line.indexOf(':') + 1).trim();
    if (short(expected) && short(received)) return { expected, received };
  }
  if (expectedLine.trimEnd() !== '- Expected' || receivedLine.trimEnd() !== '+ Received' || lines[start + 2] !== '') return;
  const before: string[] = [];
  const after: string[] = [];
  let minus = false;
  let plus = false;
  let index = start + 3;
  for (; index < lines.length && index < start + 16; index++) {
    const line = lines[index];
    if (line === '') break;
    if (line === undefined || !/^[ +-] /.test(line)) return;
    const value = line.slice(2).trim();
    if (!short(value) || value.startsWith('@@')) return;
    if (!line.startsWith('+')) before.push(value);
    if (!line.startsWith('-')) after.push(value);
    minus ||= line.startsWith('-');
    plus ||= line.startsWith('+');
  }
  const expected = before.join(' ');
  const received = after.join(' ');
  if (lines[index] === '' && (minus || plus) && expected !== received && short(expected) && short(received)) return { expected, received };
}
