import type { Survivor } from '../scout/survivors.js';

const preferred = new Set(['EqualityOperator', 'ConditionalExpression', 'LogicalOperator']);
const priority = (item: Survivor) => preferred.has(item.mutatorName) ? 0 : item.mutatorName === 'StringLiteral' ? 2 : 1;

export function orderCandidates<T extends { item: Survivor; failures: number }>(candidates: T[]): T[] {
  const buckets = new Map<number, Map<string, T[]>>();
  for (const candidate of candidates) {
    const files = buckets.get(candidate.failures) ?? new Map<string, T[]>();
    buckets.set(candidate.failures, files);
    const file = files.get(candidate.item.file) ?? [];
    files.set(candidate.item.file, file);
    file.push(candidate);
  }
  const ordered: T[] = [];
  for (const [, files] of [...buckets].sort(([a], [b]) => a - b)) {
    let round = [...files.values()].map((file) => file.sort((a, b) => priority(a.item) - priority(b.item)).values());
    while (round.length) {
      round = round.filter((file) => {
        const next = file.next();
        if (next.done) return false;
        ordered.push(next.value);
        return true;
      });
    }
  }
  return ordered;
}
