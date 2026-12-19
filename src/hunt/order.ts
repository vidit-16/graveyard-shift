import type { Survivor } from '../scout/survivors.js';

const preferred = new Set(['EqualityOperator', 'ConditionalExpression', 'LogicalOperator']);
const priority = (item: Survivor) => preferred.has(item.mutatorName) ? 0 : item.mutatorName === 'StringLiteral' ? 2 : 1;

export function orderCandidates<T extends { item: Survivor; failures: number; score?: number }>(candidates: T[]): T[] {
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
    const score = (item: T | undefined) => item?.score ?? 0;
    const ranked = [...files.values()].map((file) => file.sort((a, b) => score(b) - score(a) || priority(a.item) - priority(b.item)));
    ranked.sort((a, b) => score(b[0]) - score(a[0]));
    let round = ranked.map((file) => file.values());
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
