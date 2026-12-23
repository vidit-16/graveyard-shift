import type { OmegaDurableTaskJournalRecord as Row } from '@future-agi/omega-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Analysis } from '../analyst/index.js';
import { orderCandidates } from '../hunt/order.js';
import { timedRoles, type TimedRole, type Timing } from '../night/time.js';
import type { JournaledAttempt } from '../hunt/attempt.js';
import { huntIdentity, verdictReceiptId, type Outcome } from '../hunt/results.js';
import { journalRecords } from '../journal.js';
import { accountTracker, remoteAttention, type AccountSignal, type RemoteAccount, type ReviewWork } from '../night/attention.js';
import type { PriorCoverage } from '../night/coverage.js';
import type { PhaseResult, Shift } from '../night/index.js';
import { pauseHistory, type ModelCall, type Pause } from '../night/limits.js';
import { admissionMarker, resultMarker, type SurvivorResult } from '../night/queue.js';
import { settledBreakdown, settledStep, type SettledSurvivors } from '../night/settled.js';
import { survivorKey, survivorLabels, type Survivor } from '../scout/survivors.js';
import type { ShipResult } from '../shipper/index.js';
import type { KnownIssue } from '../scout/target.js';
import { addedLines, fileLabel } from '../shipper/delivery.js';
import type { Combined } from '../shipper/combine.js';
import type { Measurement } from './measure.js';
import { shippedTests, type ProposalRecord, type ShippedTest } from './shipped-tests.js';
import { phaseSpans, type Span } from './timeline.js';

export type Shipment = Omit<ShipResult, 'pr'> & { base: string | null; pr: NonNullable<ShipResult['pr']>; pending: boolean;
  gateReason?: string; repairAttempted?: boolean; sonarUrl?: string; pushError?: string };
type PushFailure = { file: string; head: string; reason: string; sha?: string };
type NextSurvivor = { file: string; rankedBy: string };
type RoleMinutes = Partial<Record<TimedRole, number>>;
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

type PRFacts = { function: string; openedAt: number | null; addedTests: number | null; addedLines: number | null; mutants: number;
  shippedAt?: number; tests?: ShippedTest[] };
type MutationPosition = Pick<Survivor, 'column' | 'endLine' | 'endColumn'>;

function shipmentFacts(batch: Row[], shipment: Shipment, approvals: ReadonlyMap<string, Outcome>): PRFacts {
  const { file, pr, survivors } = shipment;
  const opened = batch.find(({ stepId }) => stepId === `pr-opened:${file}`);
  const finished = batch.find(({ stepId }) => stepId === `shipment:${file}`);
  const repaired = find(batch, `repair-pushed:${file}`) === null;
  const stats = find(batch, `${repaired ? 'repair-' : ''}verified:${file}`) as { sha?: string; addedTests?: number | null; addedLines?: number | null } | undefined;
  const combined = find(batch, `combined:${file}`) as Combined | undefined;
  const plan = find(batch, 'plan') as { files?: { file: string; proposals: ProposalRecord[] }[] } | undefined;
  const proposals = plan?.files?.find((entry) => entry.file === file)?.proposals;
  const patch = repaired ? (find(batch, `repair-written:${file}`) as { patch?: string } | undefined)?.patch : combined?.patch;
  const addedTests = stats?.addedTests ?? (repaired ? null : combined?.testCount ?? null);
  const tests = stats?.sha && addedTests !== null ? shippedTests(shipment, addedTests, patch ?? '',
    !repaired && combined && proposals ? { combined, proposals, approvals } : undefined) : [];
  return { function: fileLabel(file), openedAt: pr.openedAt ?? (opened ? Date.parse(opened.updatedAt) : null), mutants: new Set(survivors).size,
    ...(finished ? { shippedAt: Date.parse(finished.updatedAt) } : {}), ...(tests.length ? { tests } : {}), addedTests,
    addedLines: stats?.addedLines ?? (repaired || !combined?.patch ? null : addedLines(combined.patch)) };
}

function gateEvidence(batch: Row[], { file }: Shipment) {
  const repairAttempted = batch.some(({ stepId }) => stepId === `repair-written:${file}`);
  const gate = (find(batch, `repair-gate-result:${file}`) ?? find(batch, `gate-result:${file}`)) as { reason?: string } | undefined;
  return { repairAttempted, ...(gate?.reason ? { gateReason: gate.reason } : {}) };
}

function shipments(rows: Row[], hunt: Row[], shift: Shift) {
  const all = successful(rows);
  const approvedByBase = new Map<string, Map<string, Outcome>>();
  for (const { result } of successful(hunt).filter(({ stepId }) => stepId.startsWith('src/'))) {
    const outcome = result as Outcome;
    if (outcome.verdict !== 'approved') continue;
    const approvals = approvedByBase.get(outcome.sha) ?? new Map<string, Outcome>();
    approvals.set(huntIdentity(outcome.key, outcome.promptHash), outcome);
    approvedByBase.set(outcome.sha, approvals);
  }
  const result = new Map<string, Shipment & { detail: PRFacts }>();
  for (const row of inShift(all, shift)) {
    if (!row.stepId.startsWith('pr-opened:')) continue;
    const { pr } = row.result as { pr: Shipment['pr'] | null };
    if (!pr) continue;
    const batch = all.filter(({ epochId }) => epochId === row.epochId);
    const file = row.stepId.slice('pr-opened:'.length);
    const base = (find(batch, 'plan') as { sha: string } | undefined)?.sha ?? null;
    const final = find(batch, `shipment:${file}`) as ShipResult | undefined;
    const shipment = final ? { ...final, base, pr, pending: false } : pendingShipment(batch, file, base, pr);
    result.set(pr.url, { ...shipment, ...gateEvidence(rows.filter(({ epochId }) => epochId === row.epochId), shipment), detail: shipmentFacts(batch, shipment, approvedByBase.get(base ?? '') ?? new Map()) });
  }
  // A PR opened before this shift may have finished a recovered shipment during it.
  for (const row of inShift(all, shift)) {
    if (!row.stepId.startsWith('shipment:')) continue;
    const final = row.result as ShipResult;
    if (!final.pr) continue;
    const batch = all.filter(({ epochId }) => epochId === row.epochId);
    const base = (find(batch, 'plan') as { sha: string } | undefined)?.sha ?? null;
    const shipment = { ...final, base, pr: final.pr, pending: false };
    result.set(final.pr.url, { ...shipment, ...gateEvidence(rows.filter(({ epochId }) => epochId === row.epochId), shipment), detail: shipmentFacts(batch, shipment, approvedByBase.get(base ?? '') ?? new Map()) });
  }
  return [...result.values()];
}

function pushFailures(rows: Row[], shift: Shift): PushFailure[] {
  const failures = new Map<string, PushFailure>();
  for (const row of inShift(rows, shift).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    if (!row.stepId.startsWith('pushed:')) continue;
    const file = row.stepId.slice('pushed:'.length);
    const batch = successful(rows).filter(({ epochId }) => epochId === row.epochId);
    const head = find(batch, `delivery-head:${file}`);
    const verified = find(batch, `verified:${file}`) as { sha?: string | null } | undefined;
    const reason = row.status === 'failed' ? row.error : row.status === 'succeeded' && typeof row.result === 'string' ? row.result : null;
    const id = JSON.stringify([row.epochId, file]);
    if (reason) failures.set(id, { file, head: typeof head === 'string' ? head : '', reason, ...(verified?.sha ? { sha: verified.sha } : {}) });
    else if (row.status === 'succeeded' && row.result === null) failures.delete(id);
  }
  return [...failures.values()];
}

type Ranking = Pick<Analysis, 'source' | 'survivors'> & { note?: string };
function savedRanking(stateDir: string, target: string, sha: string | null): Ranking | undefined {
  try {
    const saved = JSON.parse(readFileSync(join(stateDir, 'analysis.json'), 'utf8')) as (Partial<Omit<Analysis, 'source'>> & { source?: unknown }) | null;
    if (saved?.target === target && saved.sha === sha && saved.survivors &&
      (saved.source === 'sonar-and-churn' || saved.source === 'churn-and-mutation')) {
      return { source: saved.source, survivors: saved.survivors, ...(typeof saved.note === 'string' ? { note: saved.note } : {}) };
    }
  } catch { /* Hunt can run without an analysis. */ }
}

function nextSurvivor(analysis: Ranking | undefined, items: Survivor[], outstanding: string[]): NextSurvivor | undefined {
  if (!outstanding.length) return;
  const remaining = new Set(outstanding);
  const first = orderCandidates(items.flatMap((item) => {
    const key = survivorKey(item);
    return remaining.has(key) ? [{ item, failures: 0, score: analysis?.survivors[key] ?? 0 }] : [];
  }))[0];
  if (!first) return;
  return { file: first.item.file, rankedBy: !analysis ? 'mutation kind within each file' : analysis.source === 'sonar-and-churn'
    ? 'SonarQube and Git churn' : 'Git churn and mutation kind' };
}

function averageRoleMinutes(child: Row[], ship: Row[], shipping: Shipment[]): RoleMinutes {
  const result: RoleMinutes = {};
  const samples = child.filter(({ stepId }) => stepId.startsWith('time:')).map(({ result }) => result as Timing);
  const prByDelivery = new Map<string, string>(successful(ship).flatMap(({ stepId, epochId, result }) => {
    if (!stepId.startsWith('pr-opened:')) return [];
    const { pr } = result as { pr: Shipment['pr'] | null };
    return pr ? [[`${epochId}:${stepId.slice('pr-opened:'.length)}`, pr.url] as const] : [];
  }));
  const urls = new Set(shipping.filter(({ pending }) => !pending).map(({ pr }) => pr.url));
  for (const role of timedRoles) {
    let ms = 0;
    const units = new Set<string>();
    for (const sample of samples.filter((sample) => sample.role === role)) {
      const pr = sample.delivery ? prByDelivery.get(sample.delivery) : undefined;
      const keys = role === 'shipping' ? pr && urls.has(pr) ? [pr] : [] : sample.keys;
      if (!keys.length) continue;
      keys.forEach((key) => units.add(key));
      ms += sample.elapsedMs;
    }
    if (units.size) result[role] = Number((ms / 60_000 / units.size).toFixed(1));
  }
  return result;
}

export function summarizeCalls(calls: ModelCall[]) {
  const summaries = new Map<string, { name: string; calls: number; elapsedMs: number; tokens: Record<string, number> }>();
  for (const call of calls) {
    const name = `${call.role === 'health' ? 'health: ' : ''}${call.profile}/${call.model}`;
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

function networkPauses(rows: Row[], shift: Shift) {
  const outages: { start: number; end: number; reason: string }[] = [];
  const events = rows.filter(({ stepId }) => stepId.startsWith('connection:')).map(({ result }) => result)
    .filter((event): event is { time: number; online: boolean; message: string } => typeof event === 'object' && event !== null && 'time' in event)
    .sort((a, b) => a.time - b.time);
  for (const { time, online, message } of events) {
    const active = outages.at(-1);
    if (online) { if (active && active.end > time) active.end = time; }
    else if (time < shift.deadline && (!active || active.end <= time)) outages.push({ start: time, end: shift.deadline, reason: message });
  }
  return outages;
}

export function suggestedFix(explanation: string | undefined) {
  let fenced = false;
  for (const line of explanation?.split(/\r?\n/) ?? []) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (!fenced) {
      const fix = /^\s*(?:Suggested fix|Proposed fix|Suggestion):\s*(\S.*)$/i.exec(line)?.[1];
      if (fix) return fix.trim();
    }
  }
  return null;
}

export function describeOutcome(outcome: Outcome, labelFor: (key: string) => string) {
  const attempt = outcome.attempts.at(-1);
  const verification = attempt?.verification;
  const suggestion = outcome.verdict === 'possible-bug' ? suggestedFix(outcome.explanation) : null;
  const { review } = outcome;
  const reproduction = attempt?.reproduction;
  const receipts = outcome.attempts.flatMap(({ number, reproduction, upstream }) => reproduction
    ? [{ id: `${verdictReceiptId(outcome)}-${String(number)}`, ...reproduction, upstreamStatus: upstream?.status ?? null }] : []);
  const lastReceipt = reproduction ? receipts.at(-1) : undefined;
  return { key: outcome.key, label: labelFor(outcome.key), verdict: outcome.verdict, ...(suggestion ? { suggestion } : {}),
    ...(receipts.length ? { receipts } : {}),
    ...(lastReceipt ? { receiptId: lastReceipt.id } : {}),
    ...(review?.decision === 'bug' ? { promise: review.promise, when: review.when } : {}),
    ...(review?.decision === 'known-upstream' ? { upstream: review.upstream } : {}),
    reviewerReason: outcome.review?.reason ?? null,
    reason: outcome.coveredBy ? `Covered by the test for ${labelFor(outcome.coveredBy)}.`
      : outcome.explanation ?? outcome.review?.reason ?? verification?.evidence ?? 'No additional evidence.',
    approvedTests: outcome.verdict === 'approved' && verification?.verdict === 'accepted' ? verification.addedTests ?? null : null,
    reviewRejections: outcome.attempts.flatMap(({ verification: check, review }) =>
      check?.verdict === 'accepted' && review?.decision === 'reject' ? [review.reason] : []),
    rejections: outcome.attempts.flatMap(({ number, verification: check, review }) => [
      ...(check?.verdict === 'rejected' ? [`Attempt ${String(number)}: ${check.failedCheck}: ${check.evidence}`] : []),
      ...(review?.decision === 'reject' ? [`Attempt ${String(number)}: Reviewer rejected: ${review.reason}`] : []),
    ]) };
}

function shipAccess(night: Row[], ship: Row[], shift: Shift): AccountSignal[] {
  const failed = inShift(ship, shift).flatMap(({ status, updatedAt, error, stepId }) => {
    if (status !== 'failed' || !error) return [];
    const service: RemoteAccount = stepId.startsWith('gate-issues:') && error.includes('SonarQube returned') ? 'SonarQube' : 'GitHub';
    const signal = remoteAttention(service, stepId, Date.parse(updatedAt), error);
    return signal ? [signal] : [];
  });
  const restored = inShift(successful(ship), shift).flatMap(({ stepId, updatedAt }) =>
    failed.filter(({ scope }) => scope === stepId).flatMap(({ account }) => {
      const signal = remoteAttention(account === 'SonarQube' ? 'SonarQube' : 'GitHub', stepId, Date.parse(updatedAt));
      return signal ? [signal] : [];
    }));
  const startup = successful(night).flatMap(({ stepId, result, updatedAt }) => {
    if (!stepId.startsWith('ship:') || !stepId.endsWith(':failure')) return [];
    const { reason } = result as { reason: string };
    const signal = /^(?:GitHub |GS_GITHUB_TOKEN )/.test(reason) && remoteAttention('GitHub', 'access', Date.parse(updatedAt), reason);
    return signal ? [signal] : [];
  });
  return [...failed, ...restored, ...startup];
}

export type Evidence = Awaited<ReturnType<typeof collectEvidence>>;
type ReportHole = Omit<Evidence['holes'][number], 'base' | 'file' | 'line' | 'replacement' | 'mutator' | keyof MutationPosition> &
  Partial<MutationPosition> & { base?: string; file?: string; line?: number; year?: number; replacement?: string; mutator?: string };
export type DemoApproval = { preview: string; titles: string[]; holes: (ReportHole & { functionName?: string })[] };
export type Facts = Omit<Evidence, 'calls' | 'shipping' | 'incidents' | 'holes' | 'outcomes' | 'waitingReviews' | 'next' | 'pushFailures' | 'averageRoleMinutes' | 'firstRejectionTimes'> & {
  outcomes: (Omit<Evidence['outcomes'][number], 'reviewRejections'> & { reviewRejections?: string[] })[];
  shipping: (Shipment & { detail?: PRFacts; receiptId?: string })[]; incidents: Incident[];
  holes: ReportHole[];
  waitingReviews?: ReviewWork[]; next?: NextSurvivor | null; pushFailures?: PushFailure[]; averageRoleMinutes?: RoleMinutes;
  calls: ModelCall[]; measurement: Measurement; finished: number; ledger: { count: number; latestHash: string | null };
  timeline?: Span[]; knownIssues?: KnownIssue[]; nightLogName?: string; timeZone?: string; pushRemote?: string;
  demo?: { scout: string; replies: string[]; previews: string[]; killedKeys: string[]; approvals?: DemoApproval[] };
};
export type Incident = { time: number; text: string };

function pendingReviews(rows: Row[], shift: Shift, admitted: Set<string>, judged: Set<string>): ReviewWork[] {
  const latest = new Map<string, Row>();
  for (const row of inShift(successful(rows), shift).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    if (!row.stepId.startsWith('attempt:')) continue;
    const identity = row.stepId.slice(row.stepId.indexOf(':src/') + 1);
    const key = identity.slice(0, identity.lastIndexOf(':'));
    if (admitted.has(key) && !judged.has(key)) latest.set(key, row);
  }
  return [...latest].flatMap(([key, { result, epochId, stepId }]) => {
    const { readyAt, attempt } = result as JournaledAttempt;
    const identity = stepId.slice(stepId.indexOf(':src/') + 1);
    const reviewed = rows.some((row) => row.epochId === epochId && row.status === 'succeeded' &&
      row.stepId.startsWith(`review:${String(attempt.number)}:`) && row.stepId.endsWith(`:${identity}`) &&
      Boolean((row.result as { decision?: unknown } | null)?.decision));
    return readyAt === undefined || reviewed ? [] : [{ key, kind: attempt.verification === null ? 'claim' : 'test' }];
  });
}

export type RejectionTime = { key: string; time: number };

function firstRejectionTimes(hunt: Row[], verdicts: Iterable<{ outcome: Outcome; time: number; epochId: string }>): RejectionTime[] {
  const reviews = successful(hunt).filter(({ stepId }) => stepId.startsWith('review:1:'));
  return [...verdicts].flatMap(({ outcome, time, epochId }) => {
    const first = outcome.attempts.find(({ number }) => number === 1)?.review;
    if (first?.decision !== 'reject') return [];
    const suffix = `:${huntIdentity(outcome.key, outcome.promptHash)}`;
    const matching = reviews.flatMap((row) => {
      if (row.epochId !== epochId || !row.stepId.endsWith(suffix)) return [];
      const review = row.result as { decision?: { decision: string; reason: string } } | null;
      const at = Date.parse(row.updatedAt);
      return review?.decision?.decision === 'reject' && review.decision.reason === first.reason && at <= time ? [at] : [];
    });
    const [at] = matching;
    return matching.length === 1 && at !== undefined ? [{ key: outcome.key, time: at }] : [];
  });
}

export async function collectEvidence(stateDir: string, target: string, shift: Shift, reviewerAccounts: string[] = []) {
  const task = (phase: string, date?: string) => journalRecords(stateDir, `${phase}:${target}`, date);
  const [night, child, scout, hunt, ship] = await Promise.all([task('night', shift.date), task('night-phase', shift.date), task('scout'), task('hunt'), task('ship')]);
  const childSteps = successful(child);
  const scan = find(childSteps, 'scout') as PhaseResult | undefined;
  const sha = scan?.sha ?? null;
  const batchIds = scan?.batchIds ?? [];
  const analysis = (find(childSteps, 'analyst') as { note?: string } | undefined)?.note ?? 'No analysis was recorded.';
  const survivors = successful(scout).filter(({ stepId, epochId }) => batchIds.includes(stepId) && epochId === sha)
    .flatMap(({ result }) => result as Survivor[]);
  const verdicts = new Map(inShift(successful(hunt), shift).filter(({ stepId }) => stepId.startsWith('src/'))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).map(({ result, updatedAt, epochId }) => {
      const outcome = result as Outcome;
      return [outcome.key, { outcome, time: Date.parse(updatedAt), epochId }];
    }));
  const labelFor = survivorLabels(survivors);
  const outcomes = [...verdicts.values()].map(({ outcome, time }) => ({ ...describeOutcome(outcome, labelFor), time }));
  const completedCalls = childSteps.filter(({ stepId }) => stepId.startsWith('call:'));
  const completedIds = new Set(completedCalls.map(({ stepId }) => stepId.slice('call:'.length)));
  const unfinished = childSteps.filter(({ stepId }) => stepId.startsWith('call-started:') && !completedIds.has(stepId.slice('call-started:'.length)));
  const calls = [...completedCalls, ...unfinished].map(({ stepId, result }) => ({ ...(result as ModelCall), id: stepId.replace('call-started:', 'call:'),
    ...(stepId.startsWith('call-started:') ? { status: 'interrupted' } : {}) }));
  const pauseGroups: { start: number; end: number | null; lengthMs: number | null; failures: Pause[] }[] = [];
  for (const pause of pauseHistory(child)) {
    const current = pauseGroups.at(-1);
    if (!current || current.end !== null) pauseGroups.push({ start: pause.start, end: pause.end, lengthMs: pause.end === null ? null : pause.end - pause.start, failures: [pause] });
    else if (pause.end === null) current.failures.push(pause);
    else { current.end = pause.end; current.lengthMs = pause.end - current.start; }
  }
  const admitted = new Set(childSteps.flatMap(({ stepId }) => {
    const marker = stepId.indexOf(admissionMarker);
    return marker < 0 ? [] : [stepId.slice(marker + admissionMarker.length)];
  }));
  const recent = new Map<string, SurvivorResult>();
  const queueResults = childSteps.filter(({ stepId }) => stepId.includes(resultMarker))
    .map(({ stepId, result, updatedAt }) => ({ stepId, row: result as SurvivorResult, updatedAt })).sort((a, b) => a.row.index - b.row.index);
  for (const { row } of queueResults) {
    if ((recent.get(row.key)?.index ?? -1) < row.index) recent.set(row.key, row);
  }
  const permissionStops = queueResults.flatMap(({ row, stepId, updatedAt }) => {
    if (row.kind !== 'permission' && row.kind !== 'permission-requeued') return [];
    const time = Date.parse(updatedAt);
    const next = childSteps.filter((step) => step.stepId.endsWith(`${admissionMarker}${row.key}`) &&
      step.stepId !== `${stepId.split(resultMarker)[0] ?? ''}${admissionMarker}${row.key}` && Date.parse(step.updatedAt) >= time)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
    const label = labelFor(row.key);
    const role = row.role ? ` in ${row.role}` : '';
    if (row.kind === 'permission-requeued') {
      return [{ time, text: `Put ${label} back in the queue once after a permission stop${role}: ${row.reason ?? 'permission denied'}.` },
        ...(next ? [{ time: Date.parse(next.updatedAt), text: `Tried ${label} again after the permission stop.` }] : [])];
    }
    return next ? [{ time, text: `Skipped ${label} after a permission stop${role}.` },
      { time: Date.parse(next.updatedAt), text: `Retried ${label} after the permission stop.` }]
      : [{ time, text: `Left ${label} unfinished after a permission stop${role}: ${row.reason ?? 'permission denied'}.` }];
  });
  const judged = new Set(outcomes.map(({ key }) => key));
  const leftUnfinished = [...admitted].filter((key) => !judged.has(key)).map((key) => {
    const last = recent.get(key);
    const time = queueResults.findLast(({ row }) => row === last)?.updatedAt ?? null;
    const reason = last?.reason ?? 'interrupted before a verdict';
    return { key, label: labelFor(key), time, reason: last?.kind === 'permission-requeued'
      ? `${reason}; the shift ended before the queued retry finished` : reason };
  });
  const waits = [
    ...networkPauses([...successful(night), ...childSteps], shift).map((wait) => ({ ...wait, phase: 'network' as const })),
    ...successful(night).flatMap(({ stepId, result }) => {
      if (!stepId.endsWith(':backoff')) return [];
      const { start, until, reason } = result as { start: number; until: number; reason: string };
      return [{ start, end: until, reason, phase: 'retry' as const }];
    }),
  ].map((wait) => ({ ...wait, lengthMs: wait.end - wait.start }));
  const incident = (updatedAt: string, text: string) => ({ time: Date.parse(updatedAt), text });
  const recordedText = ({ updatedAt, result }: Row) => typeof result === 'string' ? [incident(updatedAt, result)] : [];
  const incidents = [
    ...permissionStops,
    ...calls.flatMap(({ role, started, status, permissionRetry, reason, elapsed }) => [
      ...(permissionRetry && status !== 'deadline' ? [{ time: started, text: `${role}: retried after a permission stop: ${permissionRetry}.` }] : []),
      ...(status === 'permission' ? [{ time: started + elapsed, text: `${role}: call stopped on permissions: ${reason ?? 'permission denied'}.` }] : []),
    ]),
    ...successful(night).flatMap((row) => {
      const { stepId, result, updatedAt } = row;
      if (stepId.endsWith(':failure')) return [incident(updatedAt, `${stepId.split(':')[0] ?? 'Phase'} stopped: ${(result as { reason: string }).reason}`)];
      return stepId.startsWith('restart:') || stepId.startsWith('connection:') ? recordedText(row) : [];
    }),
    ...childSteps.filter(({ stepId }) => stepId.startsWith('plan-event:') || stepId.startsWith('connection:') || stepId === 'prior-coverage-warning').flatMap(recordedText),
    ...inShift(successful(ship), shift).filter(({ stepId }) => stepId === 'short-gate-wait' || stepId.startsWith('repair-deferred:')).flatMap(recordedText),
    ...inShift([...scout, ...hunt, ...ship], shift).filter(({ status, error }) => status === 'failed' && !error?.startsWith('Model call deferred:'))
      .map(({ stepId, error, updatedAt }) => incident(updatedAt, `${stepId}: ${error ?? 'failed'}`)),
  ];
  const attention = accountTracker(childSteps, shipAccess(night, ship, shift)).issues;
  const resolved = new Set(outcomes.filter(({ verdict }) => verdict !== 'unreviewed').map(({ key }) => key));
  const accountIssues = attention.map((issue) => ({ ...issue, reviews: issue.end === null
    ? issue.reviews.filter(({ key }) => !resolved.has(key)) : issue.reviews }));
  // A provider pause can prevent the reviewer call from starting at all. Use the verifier's ready checkpoint.
  const signedOutReviewer = accountIssues.find(({ end, state, account }) => end === null &&
    (state === 'Signed out' || state === 'Sign-in expired') && reviewerAccounts.includes(account));
  if (signedOutReviewer) {
    const reported = new Set(accountIssues.filter(({ end }) => end === null).flatMap(({ reviews }) => reviews.map(({ key }) => key)));
    signedOutReviewer.reviews.push(...pendingReviews(hunt, shift, admitted, resolved).filter(({ key }) => !reported.has(key)));
  }
  const shipping = shipments(ship, hunt, shift);
  const resolvedShips = shipping.filter(({ pending }) => !pending);
  const holes = [...new Set(resolvedShips.map(({ base }) => base))].flatMap((base) => {
    if (!base) return [];
    const candidates = base === sha ? survivors : successful(scout).filter(({ stepId, epochId, result }) =>
      epochId === base && stepId.startsWith('batch:') && Array.isArray(result)).flatMap(({ result }) => result as Survivor[]);
    const keys = new Set(resolvedShips.filter((ship) => ship.base === base).flatMap((ship) => ship.survivors));
    const labels = base === sha ? labelFor : survivorLabels(candidates);
    const unique = new Map(candidates.map((item) => [survivorKey(item), item]));
    return [...keys].flatMap((key) => {
      const item = unique.get(key);
      if (!item) return [];
      const { file, line, column, endLine, endColumn, originalLine, mutatedLine, replacement, mutatorName } = item;
      const titles = new Set(resolvedShips.filter((ship) => ship.base === base).flatMap(({ detail }) =>
        detail.tests?.flatMap(({ title, survivors }) => title && survivors.includes(key) ? [title] : []) ?? []));
      const testTitle = titles.size === 1 ? [...titles][0] : undefined;
      return [{ key, base, file, line, column, endLine, endColumn, label: labels(key), original: originalLine, mutation: mutatedLine,
        replacement, mutator: mutatorName, ...(testTitle ? { testTitle } : {}) }];
    });
  });
  const failedShipments = inShift(successful(ship), shift).filter(({ stepId }) => stepId === 'finished')
    .flatMap(({ result }) => result as ShipResult[]).filter(({ pr, error, dropped }) => !pr && (error || dropped.length));
  const keys = new Set(survivors.map(survivorKey));
  const prior = (find(childSteps, 'prior-coverage-with-earlier-states') ?? find(childSteps, 'prior-coverage-v2') ??
    find(childSteps, 'prior-coverage')) as PriorCoverage | undefined;
  const priorKeys = new Set([...(prior?.open ?? []), ...(prior?.merged ?? [])].filter((key) => keys.has(key)));
  const seen = new Set(successful(hunt).filter(({ epochId, stepId }) => epochId === sha && stepId.startsWith('src/'))
    .map(({ result }) => (result as Outcome).key));
  const unknown = new Set(prior?.unknown);
  const closedKeys = new Set(prior?.closedSurvivors);
  const leftAlone = [...closedKeys].filter((key) => keys.has(key) && !priorKeys.has(key) && !unknown.has(key) && !seen.has(key) && !admitted.has(key));
  const shippedMutants = new Set(resolvedShips.flatMap(({ base, survivors: items }) => items.map((key) => JSON.stringify([base, key]))));
  const settled = find(childSteps, settledStep) as SettledSurvivors | undefined;
  // Credit actual work and PR coverage first if the same key appears in both records.
  const skipped = new Map(settled?.skipped.filter(({ key }) => keys.has(key) && !priorKeys.has(key) && !unknown.has(key) && !closedKeys.has(key) &&
    !admitted.has(key) && !judged.has(key) && !shippedMutants.has(JSON.stringify([sha, key]))).map((entry) => [entry.key, entry]));
  const outstanding = [...keys].filter((key) => !seen.has(key) && !priorKeys.has(key) && !unknown.has(key) && !closedKeys.has(key) && !skipped.has(key));
  const approvals = outcomes.filter(({ verdict }) => verdict === 'approved');
  const testCounts = shipping.flatMap(({ detail }) => detail.addedTests === null ? [] : [detail.addedTests]);
  const lineCounts = shipping.flatMap(({ detail }) => detail.addedLines === null ? [] : [detail.addedLines]);
  const ranking = savedRanking(stateDir, target, sha);
  const rankingOffReason = ranking?.source !== 'sonar-and-churn'
    ? /(?:^|\. )([^.;]+); ranked using Git churn and mutation kind only\./.exec(ranking?.note ?? analysis)?.[1] : undefined;
  const rejectionTimes = firstRejectionTimes(hunt, verdicts.values());
  return { target, shift, sha, batchIds, analysis, outcomes, calls, models: summarizeCalls(calls), incidents, shipping, failedShipments, holes, prior: prior ?? null, outstanding,
    ...(rejectionTimes.length ? { firstRejectionTimes: rejectionTimes } : {}),
    ...(rankingOffReason ? { rankingOffReason } : {}),
    pauses: pauseGroups, waits, leftUnfinished, accountIssues, phaseSpans: phaseSpans(night),
    next: nextSurvivor(ranking, survivors, outstanding) ?? null,
    pushFailures: pushFailures(ship, shift), averageRoleMinutes: averageRoleMinutes(childSteps, ship, shipping),
    waitingReviews: pendingReviews(hunt, shift, admitted, resolved),
    counts: { started: admitted.size, finished: admitted.size - leftUnfinished.length, unfinished: leftUnfinished.length,
      neverReached: outstanding.filter((key) => !admitted.has(key)).length, killed: shippedMutants.size,
      newTests: testCounts.length === shipping.length ? testCounts.reduce((sum, n) => sum + n, 0) : null,
      addedLines: lineCounts.length === shipping.length ? lineCounts.reduce((sum, n) => sum + n, 0) : null,
      judged: outcomes.length, approvals: approvals.length, approvedTests: approvals.reduce((sum, item) => sum + (item.approvedTests ?? 0), 0),
      coveredByPriorPR: priorKeys.size, ...(prior?.closedSurvivors ? { leftAloneByClosedPR: leftAlone.length } : {}),
      ...(settled ? { settledEarlier: skipped.size, settledEarlierByVerdict: settledBreakdown([...skipped.values()]) } : {}),
      unknownApprovedTestCounts: approvals.filter(({ approvedTests }) => approvedTests === null).length, prs: shipping.length } };
}
