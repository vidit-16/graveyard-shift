import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { JsonValue } from '@future-agi/omega-core';
import type { HuntSettings } from '../config.js';
import type { Handoff } from '../mailbox.js';
import { resetPackage, type Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import type { Role } from '../scout/log.js';
import { capturePassingTests, changedTestProblem, verify } from '../verifier/index.js';
import { testFileFor, writeTest, type Failure, type WriterRun } from '../writer/index.js';
import { ModelInterruption, type CallOptions } from '../tirion.js';
import type { Target } from '../scout/target.js';
import { reproduce } from '../verifier/reproduction.js';
import { codeExample } from './code-example.js';
import { checkUpstream } from './upstream.js';
import { fileLabel } from '../shipper/delivery.js';
import type { Attempt, Claim } from './results.js';

export type JournaledAttempt = { attempt: Attempt; diff: string | null; readyAt?: number };
export type Step = <T extends JsonValue>(id: string, action: () => Promise<T> | T) => Promise<{ result: T; replayed: boolean }>;
export type ReadStep = <T extends JsonValue>(id: string) => Promise<T | undefined>;
export async function requireStep<T extends JsonValue>(read: ReadStep, id: string): Promise<T> {
  const result = await read<T>(id);
  if (result === undefined) throw new Error(`Missing completed journal result for ${id}.`);
  return result;
}
export type RoleLog = (role: Role, event: string, duration: number, error?: string) => void;

const survivorKeyRef = (survivor: Survivor) => `survivors.json#${survivorKey(survivor)}`;

type Written = { writerModel: string; baseline: string[]; changed: boolean; result: WriterRun; problem: string | null; patch: string | null };

async function snapshot(git: Git, worktree: string, test: string): Promise<string> {
  const paths = ['.', `:(top,literal,exclude)${test}`];
  const tracked = await git(['diff', '--no-ext-diff', '--binary', 'HEAD', '--', ...paths], worktree, true);
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=normal', '--', ...paths], worktree, true);
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths], worktree, true);
  // Setup already changed the checkout (dependencies and configs). Compare against that baseline,
  // including the contents of generated untracked files in the Writer's package.
  const contents = untracked.split('\0').filter(Boolean).map((path) => {
    const file = join(worktree, path);
    const stat = lstatSync(file);
    const hash = createHash('sha256');
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    if (stat.isFile()) hash.update(readFileSync(file));
    return [path, stat.mode, hash.digest('hex')];
  });
  return JSON.stringify([tracked, status, contents]);
}

async function writerCheckpoint(git: Git, worktree: string, packageDir: string, attemptDir: string) {
  const paths = ['.', ':(exclude,glob)**/.env*', ':(exclude,glob)**/.env*/**'];
  const patch = await git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', ...paths], worktree, true);
  const files = (await git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths], worktree, true))
    .split('\0').filter(Boolean).map((relative) => {
      const path = join(worktree, relative);
      const stat = lstatSync(path);
      return { path, mode: stat.mode, content: stat.isFile() ? readFileSync(path) : null, link: stat.isSymbolicLink() ? readlinkSync(path) : null };
    });
  return async () => {
    await resetPackage(git, worktree, packageDir, true);
    await git(['-c', 'core.autocrlf=false', 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths], worktree);
    await git(['clean', '-fd', '-e', '.env*', '--', '.'], worktree);
    if (patch) {
      const path = join(attemptDir, 'writer-baseline.patch');
      writeFileSync(path, patch);
      await git(['apply', '--whitespace=nowarn', '--', path], worktree);
    }
    for (const { path, mode, content, link } of files) {
      mkdirSync(dirname(path), { recursive: true });
      if (content) writeFileSync(path, content, { mode });
      else if (link !== null) symlinkSync(link, path);
    }
  };
}

function readClaim(answer: string | null): Claim | { problem: string } | undefined {
  const text = answer?.trim() ?? '';
  const marker = (['EQUIVALENT:', 'UNREALISTIC:', 'POSSIBLE BUG:'] as const).find((prefix) => text.startsWith(prefix));
  if (!marker) return undefined;
  const explanation = text.slice(marker.length).trimStart();
  if (marker === 'POSSIBLE BUG:') {
    if (!codeExample(explanation)) return { problem: 'POSSIBLE BUG claim is missing a code example. Include a fenced standalone Vitest test asserting the promised result.' };
    const lines = explanation.split('\n').map((line) => line.trim());
    if (!['Promise:', 'When:'].every((prefix) => lines.some((line) => line.startsWith(prefix) && line.slice(prefix.length).trim()))) {
      return { problem: 'POSSIBLE BUG claim needs a Promise: quotation and a plain one-line When: condition.' };
    }
  }
  if (!explanation) return undefined;
  const verdict = marker === 'EQUIVALENT:' ? 'equivalent-claimed'
    : marker === 'UNREALISTIC:' ? 'unrealistic-claimed' : 'possible-bug-claimed';
  return { verdict, explanation };
}

export async function runAttempt(runner: CaptureRunner, git: Git, settings: HuntSettings, packageDir: string,
  worktree: string, projectDir: string, target: Target, survivor: Survivor, number: number, attemptDir: string, prompt: (retry?: Failure) => string,
  log: RoleLog, step: Step, read: ReadStep, handoff: Handoff, identity: string,
  source?: { role: 'verifier' | 'reviewer'; stepId: string }, others?: readonly Survivor[], callOptions?: () => CallOptions): Promise<{ result: JournaledAttempt; replayed: boolean; stepId: string }> {
  const { testCommand } = target;
  const timed = async <T>(role: Role, action: () => Promise<T>, outcome: (result: T) => string,
    failureReason?: (result: T) => string | undefined): Promise<T> => {
    const clock = role === 'writer' ? settings.plan?.activeTime ?? Date.now : Date.now;
    const start = clock();
    log(role, 'started', 0);
    try {
      const result = await action();
      log(role, outcome(result), clock() - start, failureReason?.(result));
      return result;
    } catch (error) {
      log(role, error instanceof ModelInterruption && error.kind === 'permission' ? 'stopped on permissions'
        : error instanceof ModelInterruption && error.kind !== 'provider' ? 'left unfinished' : 'infrastructure failure',
        clock() - start, error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
  const testFile = testFileFor(survivor.file);
  const baselineId = `baseline:${String(number)}:${identity}`;
  const writeId = `write:${String(number)}:${identity}`;
  const stepId = `attempt:${String(number)}:${identity}`;
  // Older journaled writes already include their baseline; don't run it again on upgrade.
  if (await read<Written>(writeId) === undefined) {
    await settings.plan?.checkWriter?.();
    await step(baselineId, async () => {
      await handoff('scout', 'verifier', survivorKeyRef(survivor), baselineId);
      return timed('verifier', () => capturePassingTests(runner, packageDir, testCommand, survivor), () => 'baseline captured');
    });
  }
  const written = await step<Written>(writeId, async () => {
    const baseline = await requireStep<string[]>(read, await handoff('verifier', 'writer', baselineId, writeId));
    let retry: Failure | undefined;
    if (source) {
      // Verifier's feedback is a second reference for the same handoff as the baseline.
      const ref = await handoff(source.role, 'writer', source.stepId, writeId, { detailOnly: source.role === 'verifier' });
      if (source.role === 'reviewer') {
        const { decision } = await requireStep<{ decision: { reason: string } | null }>(read, ref);
        if (decision) retry = { failedCheck: 'reviewer', evidence: decision.reason };
      } else {
        const { attempt } = await requireStep<JournaledAttempt>(read, ref);
        if (attempt.verification?.verdict === 'rejected') retry = attempt.verification;
      }
      if (!retry) throw new Error(`Missing retry feedback in ${ref}.`);
    } else {
      // Keep Scout's reference in the mailbox, but its visible route is via the baseline Verifier.
      await handoff('scout', 'writer', survivorKeyRef(survivor), writeId, { detailOnly: true });
    }
    const relativeTest = relative(worktree, join(packageDir, testFile)).replaceAll('\\', '/');
    const before = await snapshot(git, worktree, relativeTest);
    const reset = await writerCheckpoint(git, worktree, packageDir, attemptDir);
    return timed('writer', async () => {
      const result = await writeTest(runner, settings, packageDir, attemptDir, prompt(retry), reset, callOptions?.()).catch(async (error: unknown) => {
        if (!settings.plan && error instanceof ModelInterruption) await reset();
        throw error;
      });
      const outside = await snapshot(git, worktree, relativeTest) !== before;
      const patch = outside ? null : await git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', testFile], packageDir, true);
      const problem = outside ? `Expected changes only to the tracked sibling test ${testFile}; other checkout files changed.`
        : patch ? await changedTestProblem(git, packageDir, testFile) ?? null : null;
      if (outside) await reset();
      const changed = outside || Boolean(patch);
      if (!changed && result.limit === '--max-model-requests') {
        throw new ModelInterruption('request', `Writer stopped early: Tirion reached ${result.limit} without changing files.`, undefined, 'writer');
      }
      return { writerModel: result.model ?? settings.writer.model, baseline, changed, result, problem, patch: problem || !patch ? null : patch };
    }, ({ changed }) => changed ? 'test written' : 'no edit');
  });
  const verified = await step<JournaledAttempt>(stepId, async () => {
    const { result: { writer, status, limit }, writerModel, changed, problem, patch, baseline } =
      await requireStep<Written>(read, await handoff('writer', 'verifier', writeId, stepId));
    return timed<JournaledAttempt>('verifier', async () => {
      const attempt = { number, writer, writerModel };
      if (problem) return { attempt: { ...attempt, verification: { verdict: 'rejected', failedCheck: 'diff', evidence: problem } }, diff: null };
      if (changed && patch !== null) {
        if (written.replayed) {
          await resetPackage(git, worktree, packageDir, true);
          const patchFile = join(attemptDir, 'writer.patch');
          writeFileSync(patchFile, patch);
          await git(['apply', '--whitespace=nowarn', '--', patchFile], worktree);
        }
        const verification = await verify(runner, packageDir, testCommand, survivor, join(attemptDir, 'mutation.json'), baseline, others);
        return { attempt: { ...attempt, verification, patchSha256: createHash('sha256').update(patch).digest('hex') }, diff: patch,
          ...(verification.verdict === 'accepted' ? { readyAt: Date.now() } : {}) };
      }

      // A saved write from before the interruption check can still be replayed.
      const claim = status === 'completed' && !limit ? readClaim(writer.answer) : undefined;
      if (claim && 'verdict' in claim) {
        if (claim.verdict !== 'possible-bug-claimed') return { attempt: { ...attempt, verification: null, claim }, diff: null, readyAt: Date.now() };
        const { receipt, problem } = await reproduce(runner, git, projectDir, worktree, target, testFile, codeExample(claim.explanation) ?? '');
        const evidence = receipt ? { reproduction: receipt } : {};
        if (problem) return { attempt: { ...attempt, ...evidence, verification: { verdict: 'rejected', failedCheck: 'writer', evidence: problem } }, diff: null };
        if (receipt?.result === 'not-reproduced') return { attempt: { ...attempt, ...evidence, verification: null, claim }, diff: null };
        const upstream = await checkUpstream(target, fileLabel(survivor.file));
        return { attempt: { ...attempt, ...evidence, verification: null, claim, upstream }, diff: null, readyAt: Date.now() };
      }

      const evidence = claim?.problem ?? (limit ? `Tirion reached ${limit} without changing files.`
        : `Tirion completed without changing files or providing a claim.${writer.answer ? ` Reply: ${writer.answer.slice(0, 1000)}` : ''}`);
      return { attempt: { ...attempt, verification: { verdict: 'rejected', failedCheck: 'writer', evidence } }, diff: null };
    }, ({ attempt: { verification, reproduction } }) => verification?.failedCheck ? `rejected (${verification.failedCheck})`
      : reproduction?.result === 'not-reproduced' ? 'not reproduced' : verification?.verdict ?? 'claim passed to review',
    ({ attempt: { verification } }) => verification?.verdict === 'rejected' ? verification.evidence : undefined);
  });
  return { ...verified, stepId };
}
