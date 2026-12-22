/** Choose the unit label for a non-negative whole count. */
export function itemLabel(count: number): string {
  return count === 1 ? 'item' : 'items';
}
