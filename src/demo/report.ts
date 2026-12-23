import ts from 'typescript';
import { huntIdentity, type Outcome } from '../hunt/results.js';
import type { DemoApproval } from '../reporter/facts.js';
import { survivorKey, type MutationReport, type Survivor } from '../scout/survivors.js';
import { shipInputs } from '../shipper/prepare.js';

function testTitles(patch: string) {
  const titles: string[] = [];
  for (const hunk of patch.split(/^@@ .*$/m).slice(1)) {
    const added = hunk.split(/\r?\n/).filter((line) => line.startsWith('+')).map((line) => line.slice(1)).join('\n');
    const source = ts.createSourceFile('added.ts', added, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(it|test)$/.test(node.expression.text)) {
        const [title, body] = node.arguments;
        if (title && ts.isStringLiteralLike(title) && body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))) titles.push(title.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return titles;
}

function enclosingFunction(source: ts.SourceFile, { line, column, endLine, endColumn }: Survivor) {
  const start = source.getPositionOfLineAndCharacter(line - 1, column - 1);
  const end = source.getPositionOfLineAndCharacter(endLine - 1, endColumn - 1);
  function visit(node: ts.Node): string | undefined {
    if (node.getStart(source) > start || end > node.end) return;
    return ts.forEachChild(node, visit) ?? (ts.isFunctionDeclaration(node) ? node.name?.text : undefined);
  }
  return visit(source);
}

/** The preview writes the same verified proposals in file/proposal order. */
export function demoApprovals(stateDir: string, target: string, previews: string[], outcomes: Outcome[], report: MutationReport, killedKeys: string[]): DemoApproval[] {
  const { sha, files, labels } = shipInputs(stateDir, target, 'preview', new Set());
  const approved = new Map(outcomes.filter((item) => item.target === target && item.sha === sha && item.verdict === 'approved')
    .map((item) => [huntIdentity(item.key, item.promptHash), item]));
  const killed = new Set(killedKeys);
  const seen = new Set<string>();
  let index = 0;
  return files.flatMap(({ file, proposals }) => {
    const data = report.files[file];
    const source = data && ts.createSourceFile(file, data.source, ts.ScriptTarget.Latest, true);
    return proposals.flatMap(({ key, patch, claims }) => {
      const preview = previews[index++]?.split('; patch saved at ').at(-1);
      const verification = approved.get(key)?.attempts.at(-1)?.verification;
      if (!preview || verification?.verdict !== 'accepted') return [];
      const titles = testTitles(patch);
      const testTitle = verification.addedTests === 1 && titles.length === 1 ? titles[0] : undefined;
      const holes = claims.flatMap((claim) => {
        const key = survivorKey(claim);
        if (!killed.has(key) || seen.has(key)) return [];
        seen.add(key);
        const { line, column, endLine, endColumn, originalLine, mutatedLine, replacement } = claim;
        const functionName = source && enclosingFunction(source, claim);
        return [{ key, file, line, column, endLine, endColumn, label: labels[key] ?? file,
          original: originalLine, mutation: mutatedLine, replacement, ...(functionName ? { functionName } : {}), ...(testTitle ? { testTitle } : {}) }];
      });
      return [{ preview, titles, holes }];
    });
  });
}
