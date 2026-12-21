import type { OmegaDurableTaskJournalRecord as Row } from '@future-agi/omega-core';

export const phaseNames = {
  scan: 'Scanning', write: 'Writing and reviewing', ship: 'Shipping and report',
  pause: 'Paused', network: 'Waiting for the network', retry: 'Waiting to retry', unknown: 'No phase recorded',
};
type Phase = keyof typeof phaseNames;
export type Span = { phase: Phase; start: number; end: number };

export type RecordedSpan = Omit<Span, 'end'> & { end: number | null };

export function phaseSpans(rows: Row[]): RecordedSpan[] {
  const completed = new Map(rows.filter(({ status }) => status === 'succeeded').map((row) => [row.stepId, row]));
  return [...completed.values()].flatMap(({ stepId, updatedAt, result }) => {
    const match = /^(scout|analyst|hunt:\d+|ship:\d+|reporter):attempt:(\d+)$/.exec(stepId);
    if (!match) return [];
    const [, id, number] = match;
    const failure = completed.get(`${stepId}:failure`);
    const finish = completed.get(id ?? '');
    const next = completed.get(`${id ?? ''}:attempt:${String(Number(number) + 1)}`);
    const start = (result as { start?: number } | null)?.start ?? Date.parse(updatedAt);
    const end = failure ? (failure.result as { end?: number }).end ?? Date.parse(failure.updatedAt)
      : next ? Date.parse(next.updatedAt) : finish?.result ? (finish.result as { phaseFinished?: number }).phaseFinished ?? Date.parse(finish.updatedAt)
      : id === 'reporter' ? null : start;
    const phase = id === 'scout' || id === 'analyst' ? 'scan' : id?.startsWith('hunt:') ? 'write' : 'ship';
    return [{ phase, start, end }];
  });
}

export function buildTimeline(start: number, end: number, spans: RecordedSpan[]): Span[] {
  const sources = spans.map((span) => ({ ...span, start: Math.max(start, span.start), end: Math.min(end, span.end ?? end) }))
    .filter((span) => span.end > span.start);
  const boundaries = [...new Set([start, end, ...sources.flatMap((span) => [span.start, span.end])])].sort((a, b) => a - b);
  const priority: Phase[] = ['network', 'pause', 'retry', 'ship', 'write', 'scan'];
  const timeline: Span[] = [];
  if (end <= start) return timeline;
  for (const [index, from] of boundaries.entries()) {
    const to = boundaries[index + 1];
    if (to === undefined) break;
    const active = sources.filter((span) => span.start <= from && span.end >= to);
    const phase = priority.find((kind) => active.some((span) => span.phase === kind)) ?? 'unknown';
    const previous = timeline.at(-1);
    if (previous?.phase === phase) previous.end = to;
    else timeline.push({ phase, start: from, end: to });
  }
  return timeline;
}

export function timelineTotals(timeline: Span[]) {
  const totals = new Map<Phase, number>();
  for (const { phase, start, end } of timeline) totals.set(phase, (totals.get(phase) ?? 0) + end - start);
  return Object.entries(phaseNames).flatMap(([phase, name]) => {
    const ms = totals.get(phase as Phase);
    return ms === undefined ? [] : [{ phase, name, ms }];
  });
}

export const minutes = (ms: number) => ms > 0 && ms < 60_000 ? '<1 min' : `${String(Math.round(ms / 60_000))} min`;
