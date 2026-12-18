import { join } from 'node:path';
import type { HuntSettings } from '../config.js';
import { reviewerPrompt, reviewCall, type Review, type ReviewCall } from '../reviewer/index.js';
import { shortHash } from '../scout/batches.js';
import { resetPackage, type Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { buildPrompt, type Failure } from '../writer/index.js';
import { runAttempt, type JournaledAttempt, type RoleLog, type Step } from './attempt.js';
import { attemptDirectory, type Attempt, type Outcome } from './results.js';

type DecisionContext = {
  runner: CaptureRunner; git: Git; settings: HuntSettings; worktree: string; packagePath: string;
  testCommand: string; survivor: Survivor; identity: string; writerTemplate: string; reviewerTemplate: string;
  step: Step; log: RoleLog;
};

export async function decide(ctx: DecisionContext): Promise<{ verdict: Outcome['verdict']; attempts: Attempt[];
  review: Review | null; explanation?: string; diff: string | undefined }> {
  const { runner, git, settings, worktree, packagePath, testCommand, survivor, identity, step, log } = ctx;
  const packageDir = join(worktree, packagePath);
  const attempts: Attempt[] = [];
  let review: Review | null = null;
  async function attempt(number: number, retry?: Failure) {
    const reviewedIdentity = number === 3 && review ? `revision:${review.promptHash}:${shortHash(review.model)}:${shortHash(review.reason)}:${identity}` : identity;
    const dir = attemptDirectory(settings.stateDir, reviewedIdentity, number);
    const { result, replayed } = await runAttempt(runner, git,
      settings, packageDir, worktree, testCommand, survivor, number, dir,
      buildPrompt(ctx.writerTemplate, settings.target, survivor, testCommand, retry), log, step, reviewedIdentity);
    attempts.push(result.attempt);
    if (!replayed) await resetPackage(git, packageDir, true);
    return result;
  }
  async function judge(result: JournaledAttempt) {
    const { attempt, diff } = result;
    if (attempt.verification?.verdict === 'rejected') return null;
    const claim = attempt.verification === null ? attempt.claim : undefined;
    const prompt = reviewerPrompt(ctx.reviewerTemplate, settings.target, survivor,
      claim ? `${claim.verdict}: ${claim.explanation}` : diff ?? '',
      attempt.verification?.evidence ?? 'Baseline captured; no edits proposed and mutation verification not run.');
    const promptHash = shortHash(prompt);
    const model = settings.reviewer.model;
    if (attempt.writerModel.trim().toLowerCase() === model.trim().toLowerCase()) {
      throw new Error('GS_REVIEWER_MODEL must differ from the model that wrote this journaled attempt.');
    }
    const reviewId = `${promptHash}:${shortHash(model)}`;
    const calls: ReviewCall[] = [];
    for (const call of [1, 2]) {
      const result = await step(`review:${String(attempt.number)}:${reviewId}:${String(call)}:${identity}`, async () => {
        const start = Date.now();
        log('reviewer', 'started', 0);
        const dir = join(attemptDirectory(settings.stateDir, identity, attempt.number), `review-${reviewId.replace(':', '-')}`, String(call));
        const response = await reviewCall(runner, settings, worktree, packagePath, dir, prompt, claim?.verdict === 'possible-bug-claimed');
        log('reviewer', response.decision?.decision ?? 'failed call', Date.now() - start, response.error ?? undefined);
        return response;
      });
      const { decision, ...details } = result.result;
      calls.push(details);
      if (decision) return { ...decision, model, promptHash, calls } satisfies Review;
    }
    return { decision: 'unreviewed', reason: calls.map(({ error }) => error).join('; '), model, promptHash, calls } satisfies Review;
  }
  const finish = (verdict: Outcome['verdict'], diff?: string, explanation?: string) => ({
    verdict, attempts, review, diff, ...(explanation === undefined ? {} : { explanation }),
  });
  let first = await attempt(1);
  if (first.attempt.verification?.verdict === 'rejected') first = await attempt(2, first.attempt.verification);
  review = await judge(first);
  if (!review) return finish('stubborn', first.diff ?? undefined);
  first.attempt.review = review;
  const claim = first.attempt.verification === null ? first.attempt.claim : undefined;
  if (review.decision === 'unreviewed') return finish('unreviewed', first.diff ?? undefined, claim?.explanation);
  if (review.decision === 'approve') {
    if (!claim) return finish('approved', first.diff ?? undefined);
    const verdict = claim.verdict === 'equivalent-claimed' ? 'equivalent'
      : claim.verdict === 'unrealistic-claimed' ? 'unrealistic' : 'possible-bug';
    return finish(verdict, undefined, claim.explanation);
  }
  const revision = await attempt(3, { failedCheck: 'reviewer', evidence: review.reason });
  const second = await judge(revision);
  if (second) {
    revision.attempt.review = second;
    review = second;
  }
  if (second?.decision === 'unreviewed') return finish('unreviewed', revision.diff ?? undefined, claim?.explanation);
  if (second?.decision === 'approve' && revision.attempt.verification?.verdict === 'accepted') {
    return finish('approved', revision.diff ?? undefined);
  }
  return finish(claim ? 'disputed' : 'rejected-by-reviewer', revision.diff ?? undefined, claim?.explanation);
}
