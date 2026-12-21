import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createOmegaEvidenceProofReceipt, type JsonObject, type OmegaVisualProofReceiptCheck } from '@future-agi/omega-core';
import { createGroundTruthReceipt, createPromotionDecision, type PromotionDecisionKind } from '@future-agi/omega-core/harness-os-contracts';
import { createPromotionLedger, createPromotionLedgerSqliteStore, verifyPromotionChain,
  type PromotionChainVerification, type PromotionLedger } from '@future-agi/omega-core/harness-os-runtime';
import type { ModelSettings } from './config.js';
import { crew } from './crew.js';
import { approvedPatch, verdictReceiptId, type Attempt, type Outcome } from './hunt/results.js';
import type { ModelCall } from './night/limits.js';
import type { ShipResult } from './shipper/index.js';
import { verifierChecks } from './verifier/index.js';

export const ledgerPath = (stateDir: string) => join(stateDir, 'proof-ledger.sqlite');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

const actions: Record<Outcome['verdict'], PromotionDecisionKind> = {
  approved: 'promote', covered: 'promote', equivalent: 'reject', unrealistic: 'reject', 'possible-bug': 'reject', stubborn: 'reject',
  bug: 'reject', 'known-upstream': 'reject', 'not-a-bug': 'reject', 'needs-maintainer': 'needs_human', 'not-reproduced': 'reject',
  'rejected-by-reviewer': 'reject', disputed: 'needs_human', unreviewed: 'oracle_insufficient',
};

function checksFor(attempt: Attempt): OmegaVisualProofReceiptCheck[] {
  const { verification } = attempt;
  const failure = verification?.verdict === 'rejected' && verification.failedCheck !== 'writer'
    ? ('stoppedAt' in verification ? verification.stoppedAt : undefined) ?? verification.failedCheck : null;
  let stopped = false;
  return (Object.entries(verifierChecks)).map(([id, assertion]) => {
    const status = id === 'baseline' ? 'passed'
      : stopped || (!failure && verification?.verdict !== 'accepted') ? 'skipped'
        : id === failure ? 'failed' : 'passed';
    if (status === 'failed') stopped = true;
    return { id: `${String(attempt.number)}:${id}`, assertions: [assertion], status,
      ...(status === 'skipped' ? { summary: 'Not run.' } : status === 'failed' && verification ? { summary: verification.evidence } : {}) };
  });
}

function assertIntact(check: PromotionChainVerification): void {
  if (!check.valid) throw new Error(`Invalid proof ledger at entry ${String(check.brokenAtSeq)}: ${check.reason ?? 'unknown reason'}.`);
  if (check.legacyPrefix) throw new Error('Invalid proof ledger: contains unsealed entries.');
}

function requireIntact(ledger: PromotionLedger) {
  assertIntact(ledger.verifyChain());
  const entries = ledger.list();
  return { entries, count: entries.length, latestHash: entries.at(-1)?.hash ?? null };
}

export function openProofLedger(stateDir: string) {
  const store = createPromotionLedgerSqliteStore({ databasePath: ledgerPath(stateDir) });
  try { return createPromotionLedger(() => new Date().toISOString(), { entryStore: store }); }
  catch (error) { store.close?.(); throw error; }
}

type VerifiedLedger = ReturnType<typeof requireIntact>;
type LedgerAnchor = Omit<VerifiedLedger, 'entries'>;

export function verifyLedger(stateDir: string): LedgerAnchor;
export function verifyLedger(stateDir: string, options: { file?: string }): VerifiedLedger;
export function verifyLedger(stateDir: string, options?: { file?: string }): VerifiedLedger | LedgerAnchor {
  const file = options?.file ?? ledgerPath(stateDir);
  if (!existsSync(file)) throw new Error(`No proof ledger at ${file}.`);
  if (!options) {
    const { count, latestHash } = verifyLedgerFile(file);
    return { count, latestHash };
  }
  // Omega opens its store for writing. Audit a SQLite snapshot (including committed WAL data) instead.
  const dir = mkdtempSync(join(tmpdir(), 'gs-parity-'));
  try {
    const copy = ledgerPath(dir);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.prepare('SELECT payload_json FROM omega_promotion_ledger_entries LIMIT 0');
      db.prepare('VACUUM INTO ?').run(copy);
    }
    finally { db.close(); }
    return verifyLedgerFile(copy);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function verifyLedgerFile(file: string): VerifiedLedger {
  const store = createPromotionLedgerSqliteStore({ databasePath: file });
  try {
    const entries = store.load();
    assertIntact(verifyPromotionChain(entries));
    return { entries, count: entries.length, latestHash: entries.at(-1)?.hash ?? null };
  } finally { store.close?.(); }
}

export function recordReport(stateDir: string, target: string, night: string, hashes: Record<string, string>) {
  const id = digest(JSON.stringify(['night-report', target, night, hashes]));
  const ledger = openProofLedger(stateDir);
  try {
    const prior = requireIntact(ledger).entries.find(({ decision }) => decision.id === id);
    if (prior) {
      for (const [key, hash] of Object.entries(hashes)) {
        if (prior.decision.metadata?.[key] !== hash) throw new Error(`Report seal mismatch for ${key}.`);
      }
      return;
    }
    ledger.record(createPromotionDecision({ id, subject: { kind: 'graveyard-shift-report', id: `${target}:${night}` },
      decision: 'oracle_insufficient', decidedBy: crew.reporter.id, reason: 'Morning report and night log sealed.', metadata: { target, night, ...hashes } }));
  } finally { ledger.close?.(); }
}

export function recordModelCall(stateDir: string, target: string, night: string, id: string, call: ModelCall) {
  const ledger = openProofLedger(stateDir);
  try {
    if (requireIntact(ledger).entries.some(({ decision }) => decision.id === id)) return;
    ledger.record(createPromotionDecision({ id, subject: { kind: 'graveyard-shift-model-call', id, ref: night },
      decision: 'oracle_insufficient', decidedBy: call.role, reason: `Model call: ${call.status}.`, metadata: { target, ...call } }));
  } finally { ledger.close?.(); }
}

/** Hunt holds its state-owner lock across the idempotency check and append. */
export function recordVerdict(ledger: PromotionLedger, outcome: Outcome, diff: string | null,
  writer: ModelSettings, reviewer: ModelSettings): { count: number; latestHash: string | null } {
  const id = verdictReceiptId(outcome);
  const prior = requireIntact(ledger);
  if (prior.entries.some(({ decision }) => decision.id === id)) return { count: prior.count, latestHash: prior.latestHash };
  const subject = { kind: 'graveyard-shift-survivor', id: outcome.key, ref: outcome.sha };
  const checks: OmegaVisualProofReceiptCheck[] = outcome.coveredBy
    ? [{ id: 'covered', assertions: [`The approved test for ${outcome.coveredBy} killed this survivor.`], status: 'passed' }]
    : outcome.attempts.flatMap(checksFor);
  const finalAttempt = outcome.attempts.at(-1);
  if ((outcome.verdict === 'bug' || outcome.verdict === 'known-upstream') && finalAttempt?.reproduction?.result !== 'reproduced') {
    throw new Error('A bug verdict cannot be sealed without a reproduced run receipt.');
  }
  const patchSha256 = diff === null ? null : digest(outcome.verdict === 'approved' ? approvedPatch(outcome, diff) : diff);
  const reason = outcome.review?.reason ?? outcome.explanation ?? 'No reviewable test or claim.';
  const receipt = createOmegaEvidenceProofReceipt({ surface: 'graveyard-shift-hunt', subject, checks,
    metadata: { target: outcome.target, verdict: outcome.verdict, writerModel: finalAttempt?.writerModel ?? writer.model, reviewerModel: outcome.review?.model ?? reviewer.model,
      approvedTests: outcome.verdict === 'approved' && finalAttempt?.verification?.verdict === 'accepted'
        ? finalAttempt.verification.addedTests ?? null : null,
      promptHash: outcome.promptHash, coveredBy: outcome.coveredBy ?? null, patchSha256, reviewerReason: outcome.review?.reason ?? null,
      bugDecision: outcome.review && (outcome.review.decision === 'bug' || outcome.review.decision === 'known-upstream')
        ? outcome.review.decision === 'bug' ? { promise: outcome.review.promise, when: outcome.review.when } : { upstream: outcome.review.upstream } : null,
      reproductions: outcome.attempts.flatMap(({ number, reproduction, upstream }) => reproduction
        ? [{ number, ...reproduction, upstream: upstream ?? null }] : []),
      patches: outcome.attempts.map(({ number, patchSha256 }) => ({ number, sha256: patchSha256 ?? null })) },
    metrics: { tokensByAttempt: outcome.attempts.map(({ number, writer, writerModel, review }) => ({
      number, writerModel, writer: writer.tokens, reviewerModel: review?.model ?? null,
      reviewer: review?.calls.map(({ reply }) => reply?.tokens ?? null) ?? [],
      reviewerModels: review?.calls.map((call) => call.model ?? review.model) ?? [],
    })) },
  });
  const action = actions[outcome.verdict];
  const groundTruthReceipts = action === 'promote' && (outcome.coveredBy || (finalAttempt?.verification?.verdict === 'accepted' &&
    finalAttempt.review?.decision === 'approve' && diff !== null)) ? [createGroundTruthReceipt({ subject,
      verifier: { id: crew.verifier.id, kind: 'execution', trustTier: 'medium', independent: true },
      checks: (finalAttempt ? checksFor(finalAttempt) : checks).map(({ id, status, assertions }) => ({ id, status, assertions })),
    })] : [];
  // Omega's metadata is explicitly open JSON. Embed the SDK receipt in the sealed payload,
  // rather than recording an unprotected filename or inventing a new promotion decision kind.
  const evidenceProofReceipt = JSON.parse(JSON.stringify(receipt)) as JsonObject;
  ledger.record(createPromotionDecision({ id, subject, decision: action, decidedBy: 'graveyard-shift', reason,
    groundTruthReceipts, metadata: { evidenceProofReceipt } }));
  const { count, latestHash } = requireIntact(ledger);
  return { count, latestHash };
}

/** Read shipped survivors from sealed receipts, including receipts predating batch numbers. */
export function shipmentReferences(stateDir: string, target: string, destination: string): { url: string; survivors: string[] }[] {
  const shipments: { url: string; survivors: string[] }[] = [];
  if (!existsSync(ledgerPath(stateDir))) return shipments;
  const ledger = openProofLedger(stateDir);
  try {
    for (const { decision } of requireIntact(ledger).entries) {
      if (decision.subject.kind !== 'graveyard-shift-shipment') continue;
      const receipt = decision.metadata?.evidenceProofReceipt as JsonObject | undefined;
      const metadata = receipt?.metadata as JsonObject | undefined;
      if (metadata?.target !== target || !Array.isArray(metadata.survivors)) continue;
      const href = typeof metadata.url === 'string' ? metadata.url : '';
      const url = href.toLowerCase();
      const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(url)?.[1];
      const recorded = metadata.destination ?? (repo ? `github:${repo}` : url.startsWith('file:') ? 'local' : null);
      if (recorded !== destination) continue;
      const survivors = metadata.survivors.filter((key): key is string => typeof key === 'string');
      shipments.push({ url: href, survivors });
    }
    return shipments;
  } finally { ledger.close?.(); }
}

export function shippedSurvivors(stateDir: string, target: string, destination: string): Set<string> {
  return new Set(shipmentReferences(stateDir, target, destination).flatMap(({ survivors }) => survivors));
}

/** Shipper holds the same state-owner lock as Hunt. One receipt records the final state of the PR. */
export function recordShipment(ledger: PromotionLedger, target: string, destination: string, result: ShipResult, base?: string) {
  const { pr, sha, head, file, survivors, gate, dropped } = result;
  if (!pr || !sha) throw new Error('A shipped receipt requires a PR and commit.');
  const id = digest(JSON.stringify(['shipment', target, head, pr.url]));
  const prior = requireIntact(ledger);
  if (prior.entries.some(({ decision }) => decision.id === id)) return { count: prior.count, latestHash: prior.latestHash };
  const subject = { kind: 'graveyard-shift-shipment', id: `${target}:${head}`, ref: sha };
  const verification = Object.entries(verifierChecks).map(([id, assertion]) => ({ id, assertions: [assertion], status: 'passed' as const }));
  const gateCheck: OmegaVisualProofReceiptCheck = { id: 'quality-gate', assertions: ['SonarQube passed this pull request commit.'],
    status: gate === 'passed' ? 'passed' : gate === 'failed' ? 'failed' : 'skipped', summary: gate };
  const checks = [...verification, gateCheck];
  const receipt = createOmegaEvidenceProofReceipt({ surface: 'graveyard-shift-shipper', subject, checks,
    metadata: { target, destination, file, head, sha, base: base ?? null, url: pr.url, survivors, gate, dropped, error: result.error ?? null } });
  const decision = gate === 'passed' ? 'promote' : gate === 'not-run' ? 'oracle_insufficient' : 'needs_human';
  const groundTruthReceipts = gate === 'passed' ? [createGroundTruthReceipt({ subject,
    verifier: { id: crew.shipper.id, kind: 'execution', trustTier: 'medium', independent: true }, checks })] : [];
  ledger.record(createPromotionDecision({ id, subject, decision, decidedBy: crew.shipper.id, reason: `SonarQube: ${gate}.`,
    groundTruthReceipts, metadata: { evidenceProofReceipt: JSON.parse(JSON.stringify(receipt)) as JsonObject } }));
  const { count, latestHash } = requireIntact(ledger);
  return { count, latestHash };
}
