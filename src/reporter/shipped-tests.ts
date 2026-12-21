import ts from 'typescript';
import type { Combined } from '../shipper/combine.js';
import type { Outcome } from '../hunt/results.js';
import type { Survivor } from '../scout/survivors.js';
import { survivorKey } from '../scout/survivors.js';
import type { Shipment } from './facts.js';

export type ShippedTest = { title?: string; survivors: string[] };
export type ProposalRecord = { key: string; patch: string; claims: Survivor[] };

// Parse only the added code, never run it. Ignore dynamic titles and test matrices.
function testTitles(patch: string): string[] {
  return patch.split(/^@@ .*$/m).slice(1).flatMap((hunk) => {
    const added = hunk.split(/\r?\n/).filter((line) => line.startsWith('+')).map((line) => line.slice(1)).join('\n');
    const source = ts.createSourceFile('added.ts', added, ts.ScriptTarget.Latest, true);
    const titles: string[] = [];
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(it|test)$/.test(node.expression.text)) {
        const [title, body] = node.arguments;
        if (title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title)) && title.text.trim() &&
          body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))) titles.push(title.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return titles;
  });
}

export function shippedTests(shipment: Shipment, count: number, patch: string, original?: {
  combined: Combined; proposals: ProposalRecord[]; approvals: ReadonlyMap<string, Outcome>;
}): ShippedTest[] {
  const survivors = [...new Set(shipment.survivors)];
  if (shipment.pending || !shipment.sha || !survivors.length || count < 1) return [];
  const titles = testTitles(patch);
  if (count === 1) return [{ ...(titles.length === 1 ? { title: titles[0] } : {}), survivors }];
  if (!original || titles.length !== count) return [];
  const byTitle = new Map<string, Set<string>>();
  const shipped = new Set(survivors);
  for (const proposal of original.proposals) {
    if (!original.combined.accepted.includes(proposal.key)) continue;
    const decision = original.approvals.get(proposal.key)?.attempts.at(-1)?.verification;
    if (decision?.verdict !== 'accepted' || decision.addedTests !== 1) continue;
    const [title, ...rest] = testTitles(proposal.patch);
    if (!title || rest.length || titles.filter((candidate) => candidate === title).length !== 1) continue;
    const kills = byTitle.get(title) ?? new Set<string>();
    for (const key of proposal.claims.map(survivorKey)) if (shipped.has(key)) kills.add(key);
    byTitle.set(title, kills);
  }
  return titles.flatMap((title) => {
    const kills = byTitle.get(title);
    return kills?.size ? [{ title, survivors: [...kills] }] : [];
  });
}
