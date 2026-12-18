// Only single-line named imports qualify. Existing specifiers, the module, and
// any default import must be preserved; reordering or renaming is not an addition.
function importsMore(before: string, after: string): boolean {
  const pattern = /^(\s*import\s+(?:(?:type\s+)?[\w$]+\s*,\s*|type\s+)?\{)([^{}]*)(\}\s*from\s+(['"])[^'"\r\n]+\4\s*;?\s*)$/;
  const oldImport = pattern.exec(before);
  const newImport = pattern.exec(after);
  if (!oldImport || !newImport || oldImport[1] !== newImport[1] || oldImport[3] !== newImport[3]) return false;
  const names = (list: string | undefined) => (list ?? '').split(',').map((name) => name.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const oldNames = names(oldImport[2]);
  const newNames = names(newImport[2]);
  if (newNames.length <= oldNames.length || newNames.some((name) =>
    !/^(?:type )?[\w$]+(?: as [\w$]+)?$/.test(name))) return false;
  let matched = 0;
  for (const name of newNames) if (name === oldNames[matched]) matched++;
  return matched === oldNames.length;
}

const forbidden = /\.\s*(?:only|skip|todo|fails)\b|\bvi\s*\.\s*mock\b/;
// A directive can sit on an undecorated line inside a block comment.
const suppression = /(?:\/\/.*?|\/\*.*?|^\s*\*?\s*)(?:\b(?:eslint|tslint|oxlint)[- ](?:disable|ignore)|\bbiome-ignore\b|@ts-(?:ignore|expect-error|nocheck)\b|\b(?:istanbul|c8|v8|node:coverage)\s+ignore\b|\bstryker\s+disable\b)/i;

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
    if (line.startsWith('@@ ')) {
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
      if (forbidden.test(text) || suppression.test(text)) return 'The patch adds a test modifier, mock, or suppression.';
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
