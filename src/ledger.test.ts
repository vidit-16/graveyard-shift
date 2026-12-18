import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseOmegaProofReceipt } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvedPatch, type Attempt, type Outcome } from './hunt/results.js';
import { openProofLedger, recordVerdict, verifyLedger } from './ledger.js';
import { main } from './verify-ledger.js';

const writer = { profile: 'writer', model: 'writer-model' };
const reviewer = { profile: 'reviewer', model: 'reviewer-model' };
const reply = { answer: 'Looks good.', tokens: { output_tokens: 7 }, subscription_covered_usd_micros: null };
const review = { model: reviewer.model, promptHash: 'the-review', decision: 'approve', reason: 'Documented.',
  calls: [{ reply, error: null }] } as const;
const attempt: Attempt = { number: 1, writer: reply, writerModel: writer.model, verification: { verdict: 'accepted', failedCheck: null, evidence: 'Killed.' },
  review: { ...review, calls: [...review.calls] } };
const claim: Attempt = { number: 1, writer: reply, writerModel: writer.model, verification: null, claim: { verdict: 'possible-bug-claimed', explanation: 'Current behavior differs.' } };
const outcome: Outcome = { key: 'src/add/index.ts:10', target: 'date-fns', verdict: 'approved', sha: 'a'.repeat(40),
  promptHash: 'the-prompt', attempts: [attempt], review: { ...review, calls: [...review.calls] } };
const diff = 'diff --git a/test.ts b/test.ts\n';

describe('Omega proof ledger', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gs-ledger-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('makes a qualified promotion and reuses its sealed entry after reopening', () => {
    const ledger = openProofLedger(dir);
    try {
      const anchor = recordVerdict(ledger, outcome, diff, writer, reviewer);
      expect(anchor.count).toBe(1);
      expect(anchor.latestHash).toMatch(/^[0-9a-f]{64}$/);
      const decision = ledger.list()[0]?.decision;
      expect(decision).toMatchObject({ decision: 'promote', groundTruthReceipts: [{ status: 'passed' }] });
      const proof = parseOmegaProofReceipt(decision?.metadata?.evidenceProofReceipt);
      expect(proof).toMatchObject({ subject: { id: outcome.key, ref: outcome.sha }, status: 'passed', metadata: {
        verdict: 'approved', writerModel: writer.model, reviewerModel: reviewer.model, reviewerReason: 'Documented.',
        patchSha256: createHash('sha256').update(approvedPatch(outcome, diff)).digest('hex'),
      }, metrics: { tokensByAttempt: [{ writer: reply.tokens, reviewer: [reply.tokens] }] } });
      ledger.close?.();
      const reopened = openProofLedger(dir);
      try { expect(recordVerdict(reopened, outcome, diff, writer, reviewer)).toEqual(anchor); }
      finally { reopened.close?.(); }
      expect(verifyLedger(dir)).toEqual(anchor);
    } finally { ledger.close?.(); }
  });

  it.each([
    ['equivalent', 'reject'], ['unrealistic', 'reject'], ['possible-bug', 'reject'], ['stubborn', 'reject'],
    ['rejected-by-reviewer', 'reject'], ['disputed', 'needs_human'], ['unreviewed', 'oracle_insufficient'],
  ] as const)('records %s without promoting or inventing passing checks', (verdict, action) => {
    const ledger = openProofLedger(dir);
    try {
      recordVerdict(ledger, { ...outcome, verdict, attempts: [claim], review: null }, null, writer, reviewer);
      const decision = ledger.list()[0]?.decision;
      expect(decision).toMatchObject({ decision: action, groundTruthReceipts: [] });
      const proof = parseOmegaProofReceipt(decision?.metadata?.evidenceProofReceipt);
      expect(proof.metadata).toMatchObject({ verdict, patchSha256: null, reviewerReason: null });
      expect(proof.checks.map(({ status }) => status)).toEqual(['passed', ...Array<unknown>(6).fill('skipped')]);
    } finally { ledger.close?.(); }
  });

  it('marks checks after a failure not run and the previously completed checks passed', () => {
    const ledger = openProofLedger(dir);
    try {
      recordVerdict(ledger, { ...outcome, verdict: 'stubborn', attempts: [{ ...attempt, verification: {
        verdict: 'rejected', failedCheck: 'diff', stoppedAt: 'regression', evidence: 'Old test missing.',
      } }] }, null, writer, reviewer);
      const proof = parseOmegaProofReceipt(ledger.list()[0]?.decision.metadata?.evidenceProofReceipt);
      expect(proof.checks.map(({ status }) => status)).toEqual(['passed', 'passed', 'passed', 'failed', 'skipped', 'skipped', 'skipped']);
      expect(proof.checks[4]?.summary).toBe('Not run.');
    } finally { ledger.close?.(); }
  });

  it('prints the head and exits nonzero after a stored decision is altered', () => {
    const ledger = openProofLedger(dir);
    const anchor = recordVerdict(ledger, outcome, diff, writer, reviewer);
    ledger.close?.();
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('GS_STATE_DIR', dir);
    try {
      expect(main(dir)).toBe(0);
      expect(print).toHaveBeenCalledWith(`Proof ledger: 1 entries; latest hash: ${anchor.latestHash ?? ''}.`);
      const sqlite = new DatabaseSync(join(dir, 'proof-ledger.sqlite'));
      try {
        sqlite.exec("UPDATE omega_promotion_ledger_entries SET payload_json = json_set(payload_json, '$.decision.reason', 'altered')");
      } finally { sqlite.close(); }
      expect(main(dir)).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('content_hash_mismatch'));
    } finally {
      vi.unstubAllEnvs();
      print.mockRestore();
      error.mockRestore();
    }
  });
});
