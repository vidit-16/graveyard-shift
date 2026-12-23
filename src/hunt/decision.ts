import { join } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { PlanRole } from '../crew.js';
import type { Handoff } from '../mailbox.js';
import { bugInstructions, parseBugDecision } from '../reviewer/bug.js';
import type { Target } from '../scout/target.js';
import { reviewerPrompt, reviewCall, type EarlierRuling, type Review, type ReviewCall } from '../reviewer/index.js';
import { shortHash } from '../scout/batches.js';
import { resetPackage, type Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { ModelInterruption, type CallOptions } from '../tirion.js';
import { buildPrompt } from '../writer/index.js';
import { requireStep, runAttempt, type JournaledAttempt, type ReadStep, type RoleLog, type Step } from './attempt.js';
import { attemptDirectory, type Attempt, type Claim, type Outcome } from './results.js';

const claimVerdicts = {
  'equivalent-claimed': 'equivalent', 'unrealistic-claimed': 'unrealistic',
} as const satisfies Record<Exclude<Claim['verdict'], 'possible-bug-claimed'>, Outcome['verdict']>;

type DecisionContext = {
  runner: CaptureRunner; git: Git; settings: HuntSettings; worktree: string; packagePath: string;
  projectDir: string; target: Target; survivor: Survivor; identity: string; writerTemplate: string; reviewerTemplate: string;
  others: readonly Survivor[];
  step: Step; read: ReadStep; handoff: Handoff; log: RoleLog; callOptions: (role: PlanRole) => CallOptions;
  earlierRulings: () => EarlierRuling[];
  hasStep: (id: string) => Promise<boolean>;
};

export async function decide(ctx: DecisionContext): Promise<{ verdict: Outcome['verdict']; attempts: Attempt[];
  review: Review | null; explanation?: string; diff: string | undefined }> {
  const { runner, git, settings, worktree, packagePath, projectDir, target, survivor, identity, step, read, handoff, log } = ctx;
  const packageDir = join(worktree, packagePath);
  const attempts: Attempt[] = [];
  let review: Review | null = null;
  async function attempt(number: number, source?: { role: 'verifier' | 'reviewer'; stepId: string }) {
    const reviewedIdentity = number === 3 && review ? `revision:${review.promptHash}:${shortHash(review.model)}:${shortHash(review.reason)}:${identity}` : identity;
    const dir = attemptDirectory(settings.stateDir, reviewedIdentity, number);
    const { result, replayed, stepId } = await runAttempt(runner, git,
      settings, packageDir, worktree, projectDir, target, survivor, number, dir,
      (retry) => buildPrompt(ctx.writerTemplate, settings.target, survivor, target.testCommand, retry),
      log, step, read, handoff, reviewedIdentity, source, ctx.others, () => ctx.callOptions('writer'));
    attempts.push(result.attempt);
    if (!replayed) await resetPackage(git, worktree, packageDir, true);
    return { ...result, stepId };
  }
  function reviewInput({ attempt, diff }: JournaledAttempt, rulings: EarlierRuling[] = []) {
    const claim = attempt.verification === null ? attempt.claim : undefined;
    const bug = claim?.verdict === 'possible-bug-claimed';
    const prompt = reviewerPrompt(ctx.reviewerTemplate, settings.target, survivor,
      claim ? `${claim.verdict}: ${claim.explanation}` : diff ?? '',
      bug ? JSON.stringify({ runReceipt: attempt.reproduction, upstream: attempt.upstream }, null, 2)
        : attempt.verification?.evidence ?? 'Baseline captured; no edits proposed and mutation verification not run.', rulings);
    return { bug, prompt: bug ? prompt + bugInstructions(survivor.file) : prompt };
  }
  async function judge(result: JournaledAttempt & { stepId: string }): Promise<{ review: Review; stepId: string } | null> {
    const { attempt, stepId: source, readyAt } = result;
    if (attempt.verification?.verdict === 'rejected' || attempt.reproduction?.result === 'not-reproduced') return null;
    const model = settings.reviewer.model;
    const reviewStepId = (hash: string, call: number) => `review:${String(attempt.number)}:${hash}:${shortHash(model)}:${String(call)}:${identity}`;
    const { result: rulings } = await step(`review-rulings:${String(attempt.number)}:${identity}`, async () => {
      // A pre-rulings journal may already have a started, failed or completed
      // call under the original prompt hash. Keep that call's identity intact.
      const legacyHash = shortHash(reviewInput(result).prompt);
      return await ctx.hasStep(reviewStepId(legacyHash, 1)) ? [] : ctx.earlierRulings();
    });
    const input = reviewInput(result, rulings);
    const promptHash = shortHash(input.prompt);
    if (!settings.plan && attempt.writerModel.trim().toLowerCase() === model.trim().toLowerCase()) {
      throw new Error('GS_REVIEWER_MODEL must differ from the model that wrote this journaled attempt.');
    }
    const reviewId = `${promptHash}:${shortHash(model)}`;
    const calls: ReviewCall[] = [];
    let stepId = '';
    for (const call of [1, 2]) {
      stepId = reviewStepId(promptHash, call);
      const result = await step(stepId, async () => {
        const journaled = await requireStep<JournaledAttempt>(read, await handoff('verifier', 'reviewer', source, stepId));
        const { prompt, bug } = reviewInput(journaled, rulings);
        const { reproduction, upstream } = journaled.attempt;
        const clock = settings.plan?.activeTime ?? Date.now;
        const start = clock();
        log('reviewer', 'started', 0);
        const dir = join(attemptDirectory(settings.stateDir, identity, attempt.number), `review-${reviewId.replace(':', '-')}`, String(call));
        try {
          const retry = bug && call === 2 ? '\nYour previous verdict was incomplete. Recheck the evidence and return the required final JSON.' : '';
          const response = await reviewCall(runner, git, settings, worktree, packagePath, dir, prompt + retry, bug, attempt.writerModel, readyAt,
            { key: survivorKey(survivor), kind: attempt.verification === null ? 'claim' : 'test' },
            ctx.callOptions('reviewer'), bug ? (answer) => parseBugDecision(answer, reproduction,
              upstream ?? { status: 'upstream not checked', candidates: [], knownIssues: [] }, survivor.file) : undefined);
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
    const fallback = input.bug ? { decision: 'needs-maintainer' as const, reason: "the reviewer's verdict was incomplete" }
      : { decision: 'unreviewed' as const, reason: calls.map(({ error }) => error).join('; ') };
    return { stepId, review: { ...fallback, model: calls.at(-1)?.model ?? model, promptHash, calls } };
  }
  const finish = (verdict: Outcome['verdict'], diff?: string, explanation?: string) => ({
    verdict, attempts, review, diff, ...(explanation === undefined ? {} : { explanation }),
  });
  function approve({ attempt, diff }: JournaledAttempt) {
    if (attempt.verification !== null) return finish('approved', diff ?? undefined);
    const { verdict, explanation } = attempt.claim;
    if (verdict === 'possible-bug-claimed') throw new Error('A bug claim cannot be approved as a test.');
    return finish(claimVerdicts[verdict], undefined, explanation);
  }
  function settleBug(result: JournaledAttempt & { stepId: string }, judged: Review | undefined) {
    const { attempt } = result;
    if (attempt.reproduction?.result === 'not-reproduced') return finish('not-reproduced', undefined, 'Not reproduced: the assertion passed on current code.');
    const decision = judged?.decision;
    if (judged && (decision === 'bug' || decision === 'known-upstream' || decision === 'not-a-bug' || decision === 'needs-maintainer')) {
      return finish(decision, undefined, judged.reason);
    }
  }
  let first = await attempt(1);
  if (first.attempt.verification?.verdict === 'rejected') {
    first = await attempt(2, { role: 'verifier', stepId: first.stepId });
  }
  const judged = await judge(first);
  if (!judged) return settleBug(first, undefined) ?? finish('stubborn', first.diff ?? undefined);
  review = judged.review;
  first.attempt.review = review;
  const settled = settleBug(first, review);
  if (settled) return settled;
  const claim = first.attempt.verification === null ? first.attempt.claim : undefined;
  if (review.decision === 'unreviewed') return finish('unreviewed', first.diff ?? undefined, claim?.explanation);
  if (review.decision === 'approve') return approve(first);
  const revision = await attempt(3, { role: 'reviewer', stepId: judged.stepId });
  const second = (await judge(revision))?.review;
  if (second) {
    revision.attempt.review = second;
    review = second;
  }
  const settledRevision = settleBug(revision, second);
  if (settledRevision) return settledRevision;
  if (second?.decision === 'unreviewed') return finish('unreviewed', revision.diff ?? undefined, claim?.explanation);
  if (second?.decision === 'approve') return approve(revision);
  return finish(claim ? 'disputed' : 'rejected-by-reviewer', revision.diff ?? undefined, claim?.explanation);
}
