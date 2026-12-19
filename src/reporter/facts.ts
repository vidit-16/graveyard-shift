import type { OmegaDurableTaskJournalRecord as Row } from '@future-agi/omega-core';
import type { Outcome } from '../hunt/results.js';
import { journalRecords } from '../journal.js';
import type { PriorCoverage } from '../night/coverage.js';
import type { PhaseResult, Shift } from '../night/index.js';
import type { ModelCall } from '../night/limits.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { fileLabel } from '../shipper/delivery.js';
import type { ShipResult } from '../shipper/index.js';
import type { Measurement } from './measure.js';

export type Shipment = Omit<ShipResult, 'pr'> & { base: string | null; pr: NonNullable<ShipResult['pr']>; pending: boolean };
const successful = (rows: Row[]) => rows.filter(({ status }) => status === 'succeeded');
const inShift = (rows: Row[], shift: Shift) => rows.filter(({ updatedAt }) => Date.parse(updatedAt) >= shift.start);

function find(rows: Row[], id: string) {
  return rows.find((row) => row.stepId === id)?.result;
}

function pendingShipment(batch: Row[], file: string, base: string | null, pr: Shipment['pr']): Shipment {
  const combined = find(batch, `combined:${file}`) as { claims: Survivor[]; dropped: Shipment['dropped'] } | undefined;
  const verified = find(batch, `verified:${file}`) as { sha: string | null } | undefined;
  const repair = find(batch, `repair-verified:${file}`) as { sha: string | null } | undefined;
  const pushed = find(batch, `repair-pushed:${file}`);
  // A null repair-pushed result means the remote confirmed the repair. A missing result cannot confirm it yet.
  const repairInDoubt = repair?.sha && pushed === undefined;
  const sha = repairInDoubt ? null : pushed === null ? repair?.sha ?? null : verified?.sha ?? null;
  const gate = find(batch, `${pushed === null ? 'repair-' : ''}gate-result:${file}`) as { verdict: ShipResult['gate']; changed?: boolean } | string | undefined;
  return { file, base, pr, pending: true, head: '', sha: typeof gate === 'object' && gate.changed ? null : sha,
    gate: typeof gate === 'object' ? gate.verdict : gate === 'not-run' ? gate : 'no-verdict',
    survivors: combined?.claims.map(survivorKey) ?? [], dropped: combined?.dropped ?? [] };
}

function shipments(rows: Row[], shift: Shift) {
  const all = successful(rows);
  const result = new Map<string, Shipment>();
  for (const row of inShift(all, shift)) {
    if (!row.stepId.startsWith('pr-opened:')) continue;
    const { pr } = row.result as { pr: Shipment['pr'] | null };
    if (!pr) continue;
    const batch = all.filter(({ epochId }) => epochId === row.epochId);
    const file = row.stepId.slice('pr-opened:'.length);
    const base = (find(batch, 'plan') as { sha: string } | undefined)?.sha ?? null;
    const final = find(batch, `shipment:${file}`) as ShipResult | undefined;
    result.set(pr.url, final ? { ...final, base, pr, pending: false } : pendingShipment(batch, file, base, pr));
  }
  // A PR opened before this shift may have finished a recovered shipment during it.
  for (const row of inShift(all, shift)) {
    if (!row.stepId.startsWith('shipment:')) continue;
    const final = row.result as ShipResult;
    if (!final.pr) continue;
    const base = (find(all.filter(({ epochId }) => epochId === row.epochId), 'plan') as { sha: string } | undefined)?.sha ?? null;
    result.set(final.pr.url, { ...final, base, pr: final.pr, pending: false });
  }
  return [...result.values()];
}

export function summarizeCalls(calls: ModelCall[]) {
  const summaries = new Map<string, { name: string; calls: number; elapsedMs: number; tokens: Record<string, number> }>();
  for (const call of calls) {
    const name = `${call.profile}/${call.model}`;
    const total = summaries.get(name) ?? { name, calls: 0, elapsedMs: 0, tokens: {} };
    total.calls++;
    total.elapsedMs += call.elapsed;
    for (const [key, value] of Object.entries(call.tokens ?? {})) {
      if (typeof value === 'number' && key.endsWith('tokens')) total.tokens[key] = (total.tokens[key] ?? 0) + value;
    }
    summaries.set(name, total);
  }
  return [...summaries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function describeOutcome(outcome: Outcome) {
  const attempt = outcome.attempts.at(-1);
  const verification = attempt?.verification;
  const [file = '', line = '?'] = outcome.key.split(':');
  return { key: outcome.key, label: `${fileLabel(file)} line ${line}`, verdict: outcome.verdict,
    reason: outcome.explanation ?? outcome.review?.reason ?? verification?.evidence ?? 'No additional evidence.',
    approvedTests: outcome.verdict === 'approved' && verification?.verdict === 'accepted' ? verification.addedTests ?? null : null,
    rejections: outcome.attempts.flatMap(({ number, verification: check, review }) => [
      ...(check?.verdict === 'rejected' ? [`Attempt ${String(number)}: ${check.failedCheck}: ${check.evidence}`] : []),
      ...(review?.decision === 'reject' ? [`Attempt ${String(number)}: Reviewer rejected: ${review.reason}`] : []),
    ]) };
}

export type Evidence = Awaited<ReturnType<typeof collectEvidence>>;
export type Facts = Omit<Evidence, 'calls'> & { calls: ModelCall[]; measurement: Measurement; finished: number; ledger: { count: number; latestHash: string | null } };

export async function collectEvidence(stateDir: string, target: string, shift: Shift) {
  const task = (phase: string, date?: string) => journalRecords(stateDir, `${phase}:${target}`, date);
  const [night, child, scout, hunt, ship] = await Promise.all([task('night', shift.date), task('night-phase', shift.date), task('scout'), task('hunt'), task('ship')]);
  const childSteps = successful(child);
  const scan = find(childSteps, 'scout') as PhaseResult | undefined;
  const sha = scan?.sha ?? null;
  const batchIds = scan?.batchIds ?? [];
  const analysis = (find(childSteps, 'analyst') as { note?: string } | undefined)?.note ?? 'No analysis was recorded.';
  const outcomes = inShift(successful(hunt), shift).filter(({ stepId }) => stepId.startsWith('src/')).map(({ result }) => describeOutcome(result as Outcome));
  const completedCalls = childSteps.filter(({ stepId }) => stepId.startsWith('call:'));
  const completedIds = new Set(completedCalls.map(({ stepId }) => stepId.slice('call:'.length)));
  const unfinished = childSteps.filter(({ stepId }) => stepId.startsWith('call-started:') && !completedIds.has(stepId.slice('call-started:'.length)));
  const calls = [...completedCalls, ...unfinished].map(({ stepId, result }) => ({ ...(result as ModelCall), id: stepId.replace('call-started:', 'call:'),
    ...(stepId.startsWith('call-started:') ? { status: 'interrupted' } : {}) }));
  const incidents = [
    ...successful(night).flatMap(({ stepId, result }) => {
      if (stepId.endsWith(':failure')) return [`${stepId}: ${(result as { reason: string }).reason}`];
      if (stepId.startsWith('connection:') && typeof result === 'string') return [result];
      return [];
    }),
    ...childSteps.filter(({ stepId }) => stepId.startsWith('plan-event:') || stepId === 'prior-coverage-warning').flatMap(({ result }) => typeof result === 'string' ? [result] : []),
    ...inShift(successful(ship), shift).filter(({ stepId }) => stepId === 'short-gate-wait').flatMap(({ result }) => typeof result === 'string' ? [result] : []),
    ...inShift([...scout, ...hunt, ...ship], shift).filter(({ status }) => status === 'failed').map(({ stepId, error }) => `${stepId}: ${error ?? 'failed'}`),
  ];
  const shipping = shipments(ship, shift);
  const survivors = successful(scout).filter(({ stepId, epochId }) => batchIds.includes(stepId) && epochId === sha)
    .flatMap(({ result }) => result as Survivor[]);
  const closed = new Set(shipping.flatMap(({ survivors: keys }) => keys));
  const holes = survivors.filter((item) => closed.has(survivorKey(item))).map((item) => ({ key: survivorKey(item),
    label: `${fileLabel(item.file)} line ${String(item.line)}`, original: item.originalLine, mutation: item.mutatedLine }));
  const failedShipments = inShift(successful(ship), shift).filter(({ stepId }) => stepId === 'finished')
    .flatMap(({ result }) => result as ShipResult[]).filter(({ pr, error, dropped }) => !pr && (error || dropped.length));
  const keys = new Set(survivors.map(survivorKey));
  const prior = find(childSteps, 'prior-coverage') as PriorCoverage | undefined;
  const priorKeys = new Set([...(prior?.open ?? []), ...(prior?.merged ?? [])].filter((key) => keys.has(key)));
  const seen = new Set(successful(hunt).filter(({ epochId, stepId }) => epochId === sha && stepId.startsWith('src/'))
    .map(({ result }) => (result as Outcome).key));
  const outstanding = [...keys].filter((key) => !seen.has(key) && !priorKeys.has(key) && !prior?.unknown.includes(key));
  const approvals = outcomes.filter(({ verdict }) => verdict === 'approved');
  return { target, shift, sha, batchIds, analysis, outcomes, calls, models: summarizeCalls(calls), incidents, shipping, failedShipments, holes, prior: prior ?? null, outstanding,
    counts: { judged: outcomes.length, approvals: approvals.length, approvedTests: approvals.reduce((sum, item) => sum + (item.approvedTests ?? 0), 0),
      coveredByPriorPR: priorKeys.size, unknownApprovedTestCounts: approvals.filter(({ approvedTests }) => approvedTests === null).length, prs: shipping.length } };
}
