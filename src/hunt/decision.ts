import { join } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import type { Handoff } from '../mailbox.js';
import { reviewerPrompt, reviewCall, type Review, type ReviewCall } from '../reviewer/index.js';
import { shortHash } from '../scout/batches.js';
import { resetPackage, type Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { ModelInterruption, type CallOptions } from '../tirion.js';
import { buildPrompt } from '../writer/index.js';
import { requireStep, runAttempt, type JournaledAttempt, type ReadStep, type RoleLog, type Step } from './attempt.js';
import { attemptDirectory, type Attempt, type Claim, type Outcome } from './results.js';

const claimVerdicts = {
  'equivalent-claimed': 'equivalent', 'unrealistic-claimed': 'unrealistic', 'possible-bug-claimed': 'possible-bug',
} as const satisfies Record<Claim['verdict'], Outcome['verdict']>;

type DecisionContext = {
  runner: CaptureRunner; git: Git; settings: HuntSettings; worktree: string; packagePath: string;
  testCommand: string; survivor: Survivor; identity: string; writerTemplate: string; reviewerTemplate: string;
  others: readonly Survivor[];
  step: Step; read: ReadStep; handoff: Handoff; log: RoleLog; callOptions: (role: PlanRole) => CallOptions;
};

export async function decide(ctx: DecisionContext): Promise<{ verdict: Outcome['verdict']; attempts: Attempt[];
  review: Review | null; explanation?: string; diff: string | undefined }> {
  const { runner, git, settings, worktree, packagePath, testCommand, survivor, identity, step, read, handoff, log } = ctx;
  const packageDir = join(worktree, packagePath);
  const attempts: Attempt[] = [];
  let review: Review | null = null;
  async function attempt(number: number, source?: { role: 'verifier' | 'reviewer'; stepId: string }) {
    const reviewedIdentity = number === 3 && review ? `revision:${review.promptHash}:${shortHash(review.model)}:${shortHash(review.reason)}:${identity}` : identity;
    const dir = attemptDirectory(settings.stateDir, reviewedIdentity, number);
    const { result, replayed, stepId } = await runAttempt(runner, git,
      settings, packageDir, worktree, testCommand, survivor, number, dir,
      (retry) => buildPrompt(ctx.writerTemplate, settings.target, survivor, testCommand, retry),
      log, step, read, handoff, reviewedIdentity, source, ctx.others, () => ctx.callOptions('writer'));
    attempts.push(result.attempt);
    if (!replayed) await resetPackage(git, packageDir, true);
    return { ...result, stepId };
  }
  function reviewInput({ attempt, diff }: JournaledAttempt) {
    const claim = attempt.verification === null ? attempt.claim : undefined;
    return { bug: claim?.verdict === 'possible-bug-claimed', prompt: reviewerPrompt(ctx.reviewerTemplate, settings.target, survivor,
      claim ? `${claim.verdict}: ${claim.explanation}` : diff ?? '',
      attempt.verification?.evidence ?? 'Baseline captured; no edits proposed and mutation verification not run.') };
  }
  async function judge(result: JournaledAttempt & { stepId: string }): Promise<{ review: Review; stepId: string } | null> {
    const { attempt, stepId: source, readyAt } = result;
    if (attempt.verification?.verdict === 'rejected') return null;
    const promptHash = shortHash(reviewInput(result).prompt);
    const model = settings.reviewer.model;
    if (!settings.plan && attempt.writerModel.trim().toLowerCase() === model.trim().toLowerCase()) {
      throw new Error('GS_REVIEWER_MODEL must differ from the model that wrote this journaled attempt.');
    }
    const reviewId = `${promptHash}:${shortHash(model)}`;
    const calls: ReviewCall[] = [];
    let stepId = '';
    for (const call of [1, 2]) {
      stepId = `review:${String(attempt.number)}:${reviewId}:${String(call)}:${identity}`;
      const result = await step(stepId, async () => {
        const { prompt, bug } = reviewInput(await requireStep<JournaledAttempt>(read, await handoff('verifier', 'reviewer', source, stepId)));
        const clock = settings.plan?.activeTime ?? Date.now;
        const start = clock();
        log('reviewer', 'started', 0);
        const dir = join(attemptDirectory(settings.stateDir, identity, attempt.number), `review-${reviewId.replace(':', '-')}`, String(call));
        try {
          const response = await reviewCall(runner, git, settings, worktree, packagePath, dir, prompt, bug, attempt.writerModel, readyAt,
            { key: survivorKey(survivor), kind: attempt.verification === null ? 'claim' : 'test' },
            ctx.callOptions('reviewer'));
          log('reviewer', response.decision?.decision ?? 'failed call', clock() - start, response.error ?? undefined);
          return response;
        } catch (error) {
          log('reviewer', error instanceof ModelInterruption && error.kind === 'permission' ? 'stopped on permissions'
            : error instanceof ModelInterruption && error.kind !== 'provider' ? 'left unfinished' : 'infrastructure failure',
            clock() - start, error instanceof Error ? error.message : String(error));
          throw error;
        }
      });
      const { decision, ...details } = result.result;
      calls.push(details);
      if (decision) return { stepId, review: { ...decision, model: details.model ?? model, promptHash, calls } };
    }
    return { stepId, review: { decision: 'unreviewed', reason: calls.map(({ error }) => error).join('; '), model: calls.at(-1)?.model ?? model, promptHash, calls } };
  }
  const finish = (verdict: Outcome['verdict'], diff?: string, explanation?: string) => ({
    verdict, attempts, review, diff, ...(explanation === undefined ? {} : { explanation }),
  });
  function approve({ attempt, diff }: JournaledAttempt) {
    return attempt.verification === null ? finish(claimVerdicts[attempt.claim.verdict], undefined, attempt.claim.explanation)
      : finish('approved', diff ?? undefined);
  }
  let first = await attempt(1);
  if (first.attempt.verification?.verdict === 'rejected') {
    first = await attempt(2, { role: 'verifier', stepId: first.stepId });
  }
  const judged = await judge(first);
  if (!judged) return finish('stubborn', first.diff ?? undefined);
  review = judged.review;
  first.attempt.review = review;
  const claim = first.attempt.verification === null ? first.attempt.claim : undefined;
  if (review.decision === 'unreviewed') return finish('unreviewed', first.diff ?? undefined, claim?.explanation);
  if (review.decision === 'approve') return approve(first);
  const revision = await attempt(3, { role: 'reviewer', stepId: judged.stepId });
  const second = (await judge(revision))?.review;
  if (second) {
    revision.attempt.review = second;
    review = second;
  }
  if (second?.decision === 'unreviewed') return finish('unreviewed', revision.diff ?? undefined, claim?.explanation);
  if (second?.decision === 'approve') return approve(revision);
  return finish(claim ? 'disputed' : 'rejected-by-reviewer', revision.diff ?? undefined, claim?.explanation);
}
