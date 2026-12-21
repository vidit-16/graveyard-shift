import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import ts from 'typescript';

const testNames = new Set(['it', 'test', 'describe', 'suite']);
const modifiers = new Set(['only', 'skip', 'todo', 'fails', 'skipIf', 'runIf']);
const fileReaders = new Set(['readFile', 'readFileSync', 'open', 'openSync', 'createReadStream', 'readdir', 'readdirSync']);
const escapeModules = new Set(['child_process', 'worker_threads', 'vm', 'module']);

function nameOf(node: ts.Node): string | undefined {
  return ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
}

function member(node: ts.Expression) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return ts.isIdentifier(node) ? node.text : undefined;
}

function rootName(node: ts.Expression): string | undefined {
  if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return rootName(node.expression);
  return ts.isIdentifier(node) ? node.text : undefined;
}

function pathProblem(root: string, base: string, value: string): string | undefined {
  const path = value.replaceAll('\\', '/');
  if (path.split('/').some((part) => part.toLowerCase().startsWith('.env'))) return 'A proposed test may not read .env files.';
  const outside = (candidate: string) => {
    const rel = relative(root, candidate).replaceAll('\\', '/');
    return isAbsolute(rel) || rel === '..' || rel.startsWith('../');
  };
  const target = resolve(base, path);
  if (isAbsolute(path) || win32.isAbsolute(value) || path.includes(':') || outside(target)) return 'A proposed test may not read outside its package.';
  // Check the deepest existing ancestor too, so an in-package symlink cannot point out.
  for (let current = target; current !== root; current = dirname(current)) {
    try {
      if (outside(realpathSync(current))) return 'A proposed test may not follow a link outside its package.';
      break;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
  }
}

/** Inspect changed syntax in a full-context, single-file Git diff before executing it. */
export function testContentProblem(patch: string, cwd: string, testFile: string): string | undefined {
  const lines: string[] = [];
  const added = [0];
  let hunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) hunk = true;
    else if (hunk && (line.startsWith(' ') || line.startsWith('+'))) {
      added.push((added.at(-1) ?? 0) + (line[0] === '+' ? 1 : 0));
      lines.push(line.slice(1));
    }
  }
  const source = ts.createSourceFile(testFile, lines.join('\n'), ts.ScriptTarget.Latest, true);
  const root = realpathSync(cwd);
  const testDir = dirname(resolve(root, testFile));
  const lineAt = (pos: number) => source.getLineAndCharacterOfPosition(pos).line;
  const count = (line: number) => added[line] ?? added.at(-1) ?? 0;
  const changed = (node: ts.Node) => count(lineAt(node.end) + 1) > count(lineAt(node.getStart(source)));
  const addedAt = (line: number) => count(line + 1) > count(line);
  const aliases = new Set(fileReaders);
  const processNames = new Set(['process']);
  const moduleProblem = (specifier: ts.Expression) => {
    if (!ts.isStringLiteralLike(specifier)) return 'A proposed test must use a literal import path.';
    const value = specifier.text;
    if (escapeModules.has(value.replace(/^node:/, ''))) return 'A proposed test may not launch or dynamically load code outside the test runner.';
    if (value === 'dotenv' || value.startsWith('dotenv/')) return 'A proposed test may not load .env files.';
    if (value.startsWith('node:')) return undefined;
    return pathProblem(root, testDir, value);
  };
  // Resolve reader aliases from the complete file, including unchanged imports.
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const module = nameOf(statement.moduleSpecifier)?.replace(/^node:/, '');
    const bindings = statement.importClause?.namedBindings;
    if (module === 'process') {
      const defaultName = statement.importClause?.name?.text;
      if (defaultName) processNames.add(defaultName);
      if (bindings && ts.isNamespaceImport(bindings)) processNames.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings) && changed(statement) &&
          bindings.elements.some(({ name, propertyName }) => (propertyName ?? name).text === 'env')) return 'A proposed test may not import process.env.';
    }
    if (module !== 'fs' && module !== 'fs/promises') continue;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const { name, propertyName } of bindings.elements) if (fileReaders.has((propertyName ?? name).text)) aliases.add(name.text);
    }
  }
  function fileProblem(arg: ts.Expression | undefined): string | undefined {
    if (arg && ts.isStringLiteralLike(arg)) return pathProblem(root, root, arg.text);
    if (arg && ts.isNewExpression(arg) && nameOf(arg.expression) === 'URL') {
      const [path, base] = arg.arguments ?? [];
      if (path && ts.isStringLiteralLike(path) && base && ts.isPropertyAccessExpression(base) &&
          base.name.text === 'url' && ts.isMetaProperty(base.expression)) return pathProblem(root, testDir, path.text);
    }
    if (arg && ts.isCallExpression(arg) && ['join', 'resolve'].includes(member(arg.expression) ?? '')) {
      const parts = [...arg.arguments];
      const fromTest = nameOf(parts[0] ?? arg) === '__dirname' && ts.isIdentifier(parts[0] ?? arg);
      if (fromTest) parts.shift();
      if (parts.length && parts.every(ts.isStringLiteralLike)) {
        const base = fromTest ? testDir : root;
        const texts = parts.map((part) => part.text);
        for (const text of texts) {
          if (isAbsolute(text) || win32.isAbsolute(text) || text.includes(':')) return 'A proposed test may not read outside its package.';
        }
        return pathProblem(root, base, texts.join('/'));
      }
    }
    return 'A proposed test must use a literal path for file reads.';
  }
  function inspect(node: ts.Node): string | undefined {
    if (!changed(node)) return undefined;
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      const issue = node.moduleSpecifier && moduleProblem(node.moduleSpecifier);
      if (issue) return issue;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = member(node);
      const owner = rootName(node);
      if ((key === 'env' && ((owner !== undefined && processNames.has(owner)) || ts.isMetaProperty(node.expression))) ||
          ((key === 'env' || key === 'process') && owner === 'globalThis')) return 'A proposed test may not access process.env.';
      if (key && modifiers.has(key) && owner && testNames.has(owner)) return 'The patch adds a test modifier.';
    }
    if (ts.isCallExpression(node)) {
      const callee = member(node.expression);
      const [arg] = node.arguments;
      const testRoot = rootName(node.expression);
      if ((testRoot === 'it' || testRoot === 'test') && !addedAt(lineAt(node.getStart(source)))) {
        return 'The patch inserts lines inside an existing test.';
      }
      if (arg && (node.expression.kind === ts.SyntaxKind.ImportKeyword || callee === 'require')) {
        const issue = moduleProblem(arg);
        if (issue) return issue;
      }
      if (callee === 'loadEnvFile') return 'A proposed test may not read .env files.';
      if (callee && aliases.has(callee)) {
        const issue = fileProblem(arg);
        if (issue) return issue;
      }
    }
    return ts.forEachChild(node, inspect);
  }
  return inspect(source);
}
