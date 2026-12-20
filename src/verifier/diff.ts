export function namedImportParts(line: string) {
  const open = line.indexOf('{');
  if (open === -1) return undefined;
  const close = line.indexOf('}', open + 1);
  if (close === -1) return undefined;
  const list = line.slice(open + 1, close);
  if (list.includes('{')) return undefined;
  const prefix = line.slice(0, open);
  const suffix = line.slice(close + 1);
  if (!/^\s*import\s+(?:(?:type\s+)?[\w$]+\s*,\s*|type\s+)?$/.test(prefix) ||
      !/^\s*from\s+(['"])[^'"\r\n]+\1\s*(?:;\s*)?$/.test(suffix)) return undefined;
  return { prefix, list, suffix };
}

// Only single-line named imports qualify. Existing specifiers, the module, and
// any default import must be preserved; reordering or renaming is not an addition.
export const importNames = (list: string) => list.split(',').map((name) => name.trim().replace(/\s+/g, ' ')).filter(Boolean);

export function importsMore(before: string, after: string): boolean {
  const oldImport = namedImportParts(before);
  const newImport = namedImportParts(after);
  if (!oldImport || !newImport || oldImport.prefix !== newImport.prefix || oldImport.suffix !== newImport.suffix) return false;
  const oldNames = importNames(oldImport.list);
  const newNames = importNames(newImport.list);
  if (newNames.length <= oldNames.length || newNames.some((name) =>
    !/^(?:type )?[\w$]+(?: as [\w$]+)?$/.test(name))) return false;
  let matched = 0;
  for (const name of newNames) if (name === oldNames[matched]) matched++;
  return matched === oldNames.length;
}

const forbidden = /\.\s*(?:only|skip|todo|fails)\b|\bvi\s*\.\s*mock\b/;
const suppressionTokens = /\/\/|\/\*|[\r\n\u2028\u2029]|\b(?:eslint|tslint|oxlint)[- ](?:disable|ignore)|\bbiome-ignore\b|@ts-(?:ignore|expect-error|nocheck)\b|\b(?:istanbul|c8|v8|node:coverage)\s+ignore\b|\bstryker\s+disable\b/gi;

function hasSuppression(text: string): boolean {
  // A directive can sit on an undecorated line inside a block comment.
  const leading = text.trimStart();
  const bare = leading.startsWith('*') ? leading.slice(1).trimStart() : leading;
  const bareStart = text.length - bare.length;
  let afterCommentMarker = false;
  for (const { 0: token, index } of text.matchAll(suppressionTokens)) {
    switch (token) {
      case '//':
      case '/*':
        afterCommentMarker = true;
        break;
      // The text between a comment marker and a directive cannot cross a line terminator.
      case '\r':
      case '\n':
      case '\u2028':
      case '\u2029':
        afterCommentMarker = false;
        break;
      default:
        if (afterCommentMarker || index === bareStart) return true;
    }
  }
  return false;
}

export function diffProblem(patch: string): string | undefined {
  let added = 0;
  let inHunk = false;
  let removed: string[] = [];
  let inserted: string[] = [];
  const preservesLines = () => {
    let matched = 0;
    for (const line of inserted) {
      const old = removed[matched];
      if (old !== undefined && importsMore(old, line)) matched++;
    }
    return matched === removed.length;
  };
  const removal = 'The patch changes or removes an existing line (only extending an import is allowed).';
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ') || (inHunk && line.startsWith(' '))) {
      if (!preservesLines()) return removal;
      inHunk = true;
      removed = [];
      inserted = [];
    } else if (!inHunk) {
      if (/^(?:old mode|new mode|new file mode|deleted file mode|Binary files) /.test(line)) return 'Expected a text edit to the existing test file.';
    } else if (line.startsWith('-')) {
      removed.push(line.slice(1));
    } else if (line.startsWith('+')) {
      const text = line.slice(1);
      if (forbidden.test(text) || hasSuppression(text)) return 'The patch adds a test modifier, mock, or suppression.';
      added++;
      inserted.push(text);
    } else if (line === '\\ No newline at end of file' && removed.length > 0) {
      // Appending a newline to an existing line isn't an additions-only edit.
      return removal;
    }
  }
  if (!preservesLines()) return removal;
  return added === 0 ? 'The patch adds no lines.' : undefined;
}
