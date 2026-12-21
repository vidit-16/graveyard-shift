import { verdicts, type Outcome } from '../hunt/results.js';
import type { verifyLedger } from '../ledger.js';
import { survivorLabels } from '../scout/survivors.js';
import { metrics, type Counts } from './log.js';

type Verdict = Outcome['verdict'];
type Judgement = { key: string; label: string; verdict: Verdict; approvedTests: number | null };
export type PR = { number: number | null; url: string };
export type Report = { date: string; start: number; finished: number; target: string; counts: Counts; outcomes: Judgement[]; prs: PR[] };

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Invalid ${name}.`);
  return value as Record<string, unknown>;
}

function list(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Invalid ${name}.`);
  return value;
}

function text(value: unknown, name: string) {
  if (typeof value !== 'string' || !value) throw new Error(`Invalid ${name}.`);
  return value;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function count(value: unknown, name: string) {
  if (!isCount(value)) throw new Error(`Invalid ${name}.`);
  return value;
}

function verdict(value: unknown): Verdict {
  const kind = verdicts.find((kind) => kind === value);
  if (!kind) throw new Error('Invalid survivor verdict.');
  return kind;
}

export function parseReport(input: string): Report {
  const report = record(JSON.parse(input), 'report');
  const shift = record(report.shift, 'report shift');
  const date = text(shift.date, 'report date');
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error('Invalid report date.');
  const raw = record(report.counts, 'report counts');
  const counts = Object.fromEntries(metrics.map((key) => [key, count(raw[key], `report ${key}`)])) as Counts;
  const outcomes = list(report.outcomes, 'report outcomes').map((item) => {
    const row = record(item, 'report outcome');
    return { key: text(row.key, 'survivor key'), label: text(row.label, 'survivor label'), verdict: verdict(row.verdict),
      approvedTests: row.approvedTests == null ? null : count(row.approvedTests, 'outcome approved tests') };
  });
  const prs = list(report.shipping, 'report shipments').map((item) => {
    const pr = record(record(item, 'report shipment').pr, 'report PR');
    return { number: pr.number === null ? null : count(pr.number, 'PR number'), url: text(pr.url, 'PR URL') };
  });
  const target = text(report.target, 'report target');
  if (!/^[a-z\d][\w-]*$/i.test(target)) throw new Error('Invalid report target.');
  const start = count(shift.start, 'report start');
  const finished = count(report.finished, 'report finish');
  if (!Number.isFinite(new Date(start).getTime()) || !Number.isFinite(new Date(finished).getTime())) throw new Error('Invalid report time.');
  return { date, start, finished, target, counts, outcomes, prs };
}

export function ledgerRecords(entries: ReturnType<typeof verifyLedger>['entries'], report: Report) {
  const outcomes: Judgement[] = [];
  const prs = new Set<string>();
  const killed = new Set<string>();
  for (const { recordedAt, decision } of entries) {
    const kind = decision.subject.kind;
    if (kind !== 'graveyard-shift-survivor' && kind !== 'graveyard-shift-shipment') continue;
    const time = Date.parse(recordedAt);
    if (!(time >= report.start && time <= report.finished)) continue;
    const receipt = record(decision.metadata?.evidenceProofReceipt, 'ledger evidence receipt');
    const meta = record(receipt.metadata, 'ledger receipt metadata');
    if (meta.target !== report.target) continue;
    if (kind === 'graveyard-shift-survivor') {
      const key = decision.subject.id;
      const kind = verdict(meta.verdict);
      const approvedTests = kind === 'approved' && meta.approvedTests != null ? count(meta.approvedTests, 'ledger approved tests') : null;
      outcomes.push({ key, label: key, verdict: kind, approvedTests });
    } else {
      prs.add(text(meta.url, 'ledger PR URL'));
      for (const key of list(meta.survivors, 'ledger shipment survivors')) {
        killed.add(JSON.stringify([meta.base ?? null, text(key, 'ledger survivor key')]));
      }
    }
  }
  const approvals = outcomes.filter((item) => item.verdict === 'approved');
  const countedApprovedVerdicts = approvals.some(({ approvedTests }) => approvedTests === null);
  const approvedTests = approvals.reduce((sum, item) => sum + (item.approvedTests ?? 1), 0);
  return { outcomes, countedApprovedVerdicts, counts: { judged: outcomes.length, approvedTests, prs: prs.size, killed: killed.size } };
}

function group(outcomes: Judgement[]) {
  const groups = new Map<string, Judgement[]>();
  for (const item of outcomes) {
    const rows = groups.get(item.key) ?? [];
    rows.push(item);
    groups.set(item.key, rows);
  }
  return groups;
}

export function compareVerdicts(report: Judgement[], ledger: Judgement[]) {
  const left = group(report);
  const right = group(ledger);
  const issues: string[] = [];
  const labelFor = survivorLabels([]);
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const reports = left.get(key) ?? [];
    const remaining = [...(right.get(key) ?? [])];
    const label = reports[0]?.label ?? `${labelFor(key)} [${key}]`;
    const missing = reports.filter(({ verdict }) => {
      const index = remaining.findIndex((row) => row.verdict === verdict);
      if (index < 0) return true;
      remaining.splice(index, 1);
      return false;
    });
    for (const { verdict } of missing) {
      const other = remaining.shift();
      issues.push(other ? `${label}: report ${verdict}, ledger ${other.verdict}` : `${label}: missing from ledger (${verdict})`);
    }
    for (const { verdict } of remaining) issues.push(`${label}: extra in ledger (${verdict})`);
  }
  return issues;
}

export function checkOutcomeTotals(report: Report) {
  const kills = report.outcomes.filter(({ verdict }) => verdict === 'approved' || verdict === 'covered').length;
  const other = report.outcomes.length - kills;
  const { killed, judged } = report.counts;
  const issues: string[] = [];
  if (kills !== killed) issues.push(`approved + covered = ${String(kills)}, report killed = ${String(killed)}`);
  if (killed + other !== judged) issues.push(`${String(killed)} killed + ${String(other)} other outcomes ≠ ${String(judged)} judged`);
  return issues;
}
