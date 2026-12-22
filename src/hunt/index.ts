import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { JsonValue, OmegaDurableTaskStepDefinition, OmegaDurableTaskStepHandler } from '@future-agi/omega-core';
import { analysisScores } from '../analyst/index.js';
import type { PlanRole } from '../crew.js';
import type { HuntSettings } from '../config.js';
import { activity, openScoutJournal, type ScoutJournal } from '../journal.js';
import { openProofLedger, recordVerdict } from '../ledger.js';
import { huntMailbox } from '../mailbox.js';
import { shortHash } from '../scout/batches.js';
import { resetPackage } from '../scout/git.js';
import { acquireLock, waitForLock } from '../scout/lock.js';
import { cleanInterruptedReferences, referenceCopies } from '../scout/references.js';
import { createLog, createNightLog, oneLine, type Log } from '../scout/log.js';
import { commandLockPath, createRunner, type CaptureRunner } from '../scout/runner.js';
import { checkoutActivities, commitPattern, gitRunner, readTemplate, remoteCommit, resetCheckout } from '../scout/setup.js';
import { mutationExcerpt, survivorKey, survivorLabels, type Survivor } from '../scout/survivors.js';
import { loadTarget } from '../scout/target.js';
import { ModelInterruption } from '../tirion.js';
import { requireStep, type JournaledAttempt, type ReadStep, type RoleLog, type Step } from './attempt.js';
import type { ReviewCall } from '../reviewer/index.js';
import { decide } from './decision.js';
import { earlierRulings } from './rulings.js';
import { huntIdentity, publishOutcome, type Outcome } from './results.js';
import { orderCandidates } from './order.js';

type Candidate = Survivor & { key: string };
interface Summary { target?: string; sha?: string; survivors: Candidate[]; batchIds?: string[] }

function candidateIdentity(stepId: string): string {
  if (stepId.startsWith('src/')) return stepId;
  const start = stepId.indexOf(':src/');
  return start < 0 ? '' : stepId.slice(start + 1);
}

function legacyKey({ file, line, column, mutatorName, replacement }: Survivor): string {
  return `${file}:${String(line)}:${String(column)}:${mutatorName}:${shortHash(replacement)}`;
}

export function loadCandidates(stateDir: string, target: string): Summary {
  const summary = JSON.parse(readFileSync(join(stateDir, 'survivors.json'), 'utf8')) as Summary;
  if (summary.target !== undefined && summary.target !== target) throw new Error(`survivors.json is for ${summary.target}, not ${target}. Run Scout for ${target}.`);
  if (summary.sha !== undefined && !commitPattern.test(summary.sha)) throw new Error('Invalid Scout commit in survivors.json.');
  if (!Array.isArray(summary.survivors)) throw new Error('survivors.json must contain a survivors array.');
  for (const item of summary.survivors) {
    if (!item.file.startsWith('src/') || /[\\:,\r\n]/.test(item.file) || posix.normalize(item.file) !== item.file ||
        [item.line, item.column, item.endLine, item.endColumn].some((value) => !Number.isSafeInteger(value) || value < 1) ||
        item.endLine < item.line || (item.endLine === item.line && item.endColumn < item.column) ||
        (item.key !== survivorKey(item) && item.key !== legacyKey(item))) {
      throw new Error('Invalid survivor path, range, or key in survivors.json.');
    }
  }
  return summary;
}

function loggedActivity(log: Log, id: string, handler: OmegaDurableTaskStepHandler): OmegaDurableTaskStepDefinition {
  return activity(id, async (context) => {
    const start = Date.now();
    log(id, 'started', 0);
    try {
      const result = await handler(context);
      log(id, 'finished', Date.now() - start);
      return result;
    } catch (error) {
      log(id, 'failed', Date.now() - start, error instanceof Error ? error.message : String(error));
      throw error;
    }
  });
}

class FailedStep extends Error {}

async function runSteps(journal: ScoutJournal, log: Log, steps: OmegaDurableTaskStepDefinition[]) {
  const receipt = await journal.run(steps);
  for (const step of receipt.steps) {
    if (step.status !== 'succeeded') throw new FailedStep(`${step.stepId}: ${step.error ?? step.status}`);
    if (step.replayed) log(step.stepId, 'replayed', 0);
  }
  if (receipt.steps.length !== steps.length) throw new Error('Hunt did not receive all journal results.');
  return receipt.steps;
}

export class HuntTempFailure extends Error {
  readonly exitCode = 75;

  constructor(message: string, readonly outcomes: readonly Outcome[], options?: ErrorOptions) {
    super(message, options);
  }
}

export type Unfinished = { key: string; error?: string; queued?: true };
export type QueuedPermission = { reason: string; role?: PlanRole };
export type HuntOptions = { admit?: (key: string) => Promise<boolean>; night?: string; sha?: string; excluded?: ReadonlySet<string>;
  priority?: (key: string, waitingForReview: boolean) => number;
  showRestart?: boolean;
  recordTime?: (sample: import('../night/time.js').Timing) => Promise<void>;
  queuedPermission?: (key: string) => QueuedPermission | undefined;
  onResult?: (key: string, kind: 'finished' | 'technical' | 'timeout' | 'deadline' | 'permission' | 'permission-requeued' | 'request', reason?: string, role?: PlanRole, detail?: string, selected?: HuntSettings['writer']) => Promise<void>;
};

async function waitingForReview(journal: ScoutJournal, completed: Set<string>) {
  const attempts = new Map<string, { id: string; number: number }>();
  const reviewed = new Set<string>();
  for (const id of completed) {
    const identity = candidateIdentity(id);
    if (!identity || completed.has(identity) || completed.has(`decision:${identity}`)) continue;
    if (id.startsWith('attempt:')) {
      const number = Number(id.split(':')[1]);
      if (number > (attempts.get(identity)?.number ?? 0)) attempts.set(identity, { id, number });
    } else if (id.startsWith('review:')) {
      const [, number, , , call] = id.split(':', 5);
      const review = await journal.completedResult(id) as (ReviewCall & { decision: unknown }) | undefined;
      if (call === '2' || review?.decision) reviewed.add(`${number ?? ''}:${identity}`);
    }
  }
  const ready = new Set<string>();
  for (const [identity, { id, number }] of attempts) {
    if (reviewed.has(`${String(number)}:${identity}`)) continue;
    const attempt = await journal.completedResult(id) as JournaledAttempt | undefined;
    if (attempt?.readyAt !== undefined) ready.add(identity);
  }
  return ready;
}

export async function runHunt(projectDir: string, settings: HuntSettings, limit: number,
  runner: CaptureRunner = createRunner(settings.stateDir), report?: (items: Unfinished[]) => void, options: HuntOptions = {}): Promise<Outcome[]> {
  if (settings.writer.model.trim().toLowerCase() === settings.reviewer.model.trim().toLowerCase()) {
    throw new Error('GS_REVIEWER_MODEL must differ from GS_WRITER_MODEL.');
  }
  const { stateDir, target: name } = settings;
  const log = createLog(projectDir, 'hunt');
  const night = createNightLog(projectDir, options.night, options.night ? name : undefined);
  const showRestart = options.showRestart ?? !options.night;
  const withReason = (message: string, reason?: string) => reason ? `${message}: ${reason}` : message;
  const start = Date.now();
  log('hunt', 'started', 0);
  try {
    mkdirSync(stateDir, { recursive: true });
    const unlock = acquireLock(join(stateDir, 'hunt-owner.sqlite'));
    try {
      // The same lock guards all command workers, including any orphan of a killed Hunt.
      const releaseCommandLock = await waitForLock(commandLockPath(stateDir));
      releaseCommandLock();
      const target = loadTarget(projectDir, name);
      const git = gitRunner(runner);
      const worktree = join(stateDir, 'work', name, 'writer');
      const packageDir = join(worktree, target.packageDir);
      const references = referenceCopies(git, worktree, target.referencePackages);
      if (references) cleanInterruptedReferences(packageDir);
      await resetCheckout(git, worktree, packageDir, log, true);
      const summary = loadCandidates(stateDir, name);
      const labelFor = survivorLabels(summary.survivors);
      const logLabel = survivorLabels(summary.survivors, true);
      if (options.sha && summary.sha !== options.sha) throw new Error('The Scout summary no longer matches this night’s pinned commit.');
      if (summary.survivors.length === 0) {
        if (showRestart && night.resumed) night.write('system', 'picked up again, 0 finished steps kept');
        log('hunt', 'finished', Date.now() - start);
        return [];
      }
      const scout = join(stateDir, 'work', name, 'scout');
      // Brief 02 summaries predate commit metadata; prefer the existing Scout clone over a moving HEAD.
      const sha = summary.sha ?? (existsSync(scout)
        ? (await git(['rev-parse', 'HEAD'], scout)).trim() : await remoteCommit(git, target.repo, projectDir));
      if (!commitPattern.test(sha)) throw new Error('Could not determine the commit scanned by Scout.');
      const journal = await openScoutJournal(stateDir, `hunt:${name}`, sha);
      const logged = (id: string, handler: OmegaDurableTaskStepHandler) => loggedActivity(log, id, handler);
      const unfinished = new Map<string, Unfinished>();
      try {
        const setup = checkoutActivities(projectDir, worktree, packageDir, target, sha, git, runner, logged);
        const writerTemplate = readTemplate(projectDir, 'writer-prompt.md');
        const reviewerTemplate = readTemplate(projectDir, 'reviewer-prompt.md');
        const promptHash = shortHash(writerTemplate);
        const history = new Map<string, { failures: number; error?: string }>();
        const completedSteps = new Set(await journal.completedSteps());
        for (const step of [...await journal.failedSteps()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
          const identity = candidateIdentity(step.stepId);
          if (!identity || step.error?.startsWith('Model call deferred:')) continue;
          const failures = (history.get(identity)?.failures ?? 0) + 1;
          history.set(identity, { failures, error: step.error ?? 'Unknown journal failure' });
        }
        // A prompt change can reopen Writer attempts, but does not invalidate coverage at this commit.
        const survivorsByKey = new Map(summary.survivors.map((item) => [survivorKey(item), item]));
        function reviewSurvivor(key: string) {
          const item = survivorsByKey.get(key);
          // Old Scout summaries have correct positions but truncated excerpts and keys.
          return !item || key === item.key ? item : { ...item, key,
            ...mutationExcerpt(readFileSync(join(packageDir, item.file), 'utf8').split(/\r?\n/), item) };
        }
        const priorCoverage = new Map<string, string>();
        for (const id of completedSteps) {
          const key = id.slice(0, id.lastIndexOf(':'));
          if (!survivorsByKey.has(key) || id === huntIdentity(key, promptHash)) continue;
          const prior = await journal.completedResult(id) as Outcome | undefined;
          if (prior?.verdict === 'covered') priorCoverage.set(key, id);
        }
        let remaining = limit;
        const scores = analysisScores(stateDir, name, sha);
        const ready = options.priority && await waitingForReview(journal, completedSteps);
        const candidates = orderCandidates(summary.survivors.filter((item) => !options.excluded?.has(survivorKey(item))).map((item) => {
          const key = survivorKey(item);
          const identity = priorCoverage.get(key) ?? huntIdentity(key, promptHash);
          const previous = history.get(identity);
          if (!completedSteps.has(identity)) unfinished.set(key, { key, ...(previous?.error ? { error: previous.error } : {}) });
          return { item, key, identity, failures: previous?.failures ?? 0, score: scores[key] ?? 0 };
        })).sort((a, b) => ready && options.priority ? options.priority(a.key, ready.has(a.identity)) - options.priority(b.key, ready.has(b.identity)) : 0);
        if (showRestart && night.resumed) {
          const identities = new Set(candidates.map(({ identity }) => identity));
          const setupIds = new Set(setup.map(({ stepId }) => stepId));
          const kept = [...completedSteps].filter((id) => setupIds.has(id) || identities.has(candidateIdentity(id))).length;
          night.write('system', `picked up again, ${String(kept)} finished steps kept`);
        }
        await runSteps(journal, log, setup);
        const outcomes = new Map<string, Outcome>();
        let failures = 0;
        let needsReset = false;
        const byKey = new Map(candidates.map((candidate) => [candidate.key, candidate]));
        async function cover(approved: Outcome) {
          const verification = approved.attempts.at(-1)?.verification;
          if (approved.verdict !== 'approved' || verification?.verdict !== 'accepted') return;
          for (const key of verification.killed ?? []) {
            const candidate = byKey.get(key);
            if (!candidate || completedSteps.has(candidate.identity)) continue;
            const outcome: Outcome = { key, target: name, sha, promptHash, verdict: 'covered', coveredBy: approved.key,
              explanation: `Covered by the test for ${labelFor(approved.key)}.`, attempts: [], review: null };
            await runSteps(journal, log, [logged(candidate.identity, () => {
              const ledger = openProofLedger(stateDir);
              try { recordVerdict(ledger, outcome, null, settings.writer, settings.reviewer); }
              finally { ledger.close?.(); }
              publishOutcome(stateDir, outcome, undefined);
              return { result: outcome };
            })]);
            completedSteps.add(candidate.identity);
            unfinished.delete(key);
            night.write('system', `${logLabel(key)} -> covered by the test for ${logLabel(approved.key)}`);
          }
        }
        // Recover an approval that was finalized just before its covered outcomes.
        for (const { identity } of candidates) {
          if (!completedSteps.has(identity)) continue;
          const approved = await journal.completedResult(identity) as Outcome | undefined;
          if (approved) await cover(approved);
        }
        const later = [...candidates];
        const localPermission = new Map<string, QueuedPermission>();
        for (const candidate of later) {
          const { item, key, identity } = candidate;
          const localRetry = localPermission.get(key);
          const permission = localRetry ?? options.queuedPermission?.(key);
          if (!completedSteps.has(identity) && !localRetry) {
            const admitted = options.admit ? await options.admit(key) : remaining-- > 0;
            if (!admitted) continue;
          }
          const started = Date.now();
          const label = logLabel(key);
          const readable = { roleFailed: false, roleLeftUnfinished: false };
          let retryPermission = permission;
          if (permission && !completedSteps.has(identity)) night.write('system', `${label} -> trying again after the permission stop: ${permission.reason}`);
          try {
            const completed = await journal.completedResult(identity) as Outcome | undefined;
            if (completed) {
              log(identity, 'replayed', 0);
              outcomes.set(key, completed);
              await options.onResult?.(key, 'finished');
              continue;
            }
            if (needsReset) await resetPackage(git, packageDir, true);
            const survivor = reviewSurvivor(key) ?? item;
            const timings: import('../night/time.js').Timing[] = [];
            const step: Step = async <T extends JsonValue>(id: string, action: () => T | Promise<T>) => {
              let interruption: ModelInterruption | undefined;
              try {
                const [record] = await runSteps(journal, log, [logged(id, async () => {
                  timings.length = 0;
                  try { return { result: await action() }; }
                  catch (error) {
                    if (error instanceof ModelInterruption) {
                      interruption = error;
                      if (error.kind !== 'provider') throw new Error(`Model call deferred: ${error.kind}`, { cause: error });
                    }
                    throw error;
                  } finally {
                    for (const timing of timings) await options.recordTime?.(timing);
                  }
                })]);
                if (!record) throw new Error(`Missing journal result for ${id}.`);
                return { result: record.result as T, replayed: record.replayed };
              } catch (error) { throw interruption ?? error; }
            };
            const read: ReadStep = async <T extends JsonValue>(id: string) => await journal.completedResult(id) as T | undefined;
            const handoff = huntMailbox(stateDir, name, sha, identity, (id, event) => { log(id, event, 0); },
              (from, to) => { if (to !== 'reporter') night.write(`${from} → ${to}`, label); });
            const roleLog: RoleLog = (role, event, duration, error) => {
              log(`${role}:${identity}`, event, duration, error);
              if (event !== 'started' && (role === 'writer' || role === 'reviewer' || role === 'verifier')) {
                timings.push({ role, keys: [key], elapsedMs: duration });
              }
              if (event === 'started' && role !== 'writer' && role !== 'reviewer') return;
              const unfinished = event === 'infrastructure failure';
              if (unfinished) readable.roleFailed = true;
              if (event === 'left unfinished') readable.roleLeftUnfinished = true;
              night.write(role, withReason(`${label} -> ${event}${unfinished ? '; left unfinished' : ''}`, error), duration);
            };
            const decisionId = `decision:${identity}`;
            type Pending = { outcome: Outcome; diff: string | null; writer: HuntSettings['writer']; reviewer: HuntSettings['reviewer'] };
            let pending = await journal.completedResult(decisionId) as Pending | undefined;
            if (!pending) {
              const { diff, ...decision } = await decide({ runner, git, settings, worktree, packagePath: target.packageDir,
                projectDir, target, survivor, identity, others: candidates.filter((candidate) =>
                  candidate.key !== key && candidate.item.file === item.file && !completedSteps.has(candidate.identity)).map(({ item }) => item),
                writerTemplate, reviewerTemplate, step, read, handoff, log: roleLog, hasStep: (id) => journal.hasStep(id),
                earlierRulings: () => earlierRulings(stateDir, name, sha, survivor, reviewSurvivor),
                callOptions(role) {
                  const previousStop = retryPermission && (!retryPermission.role || retryPermission.role === role) ? retryPermission.reason : undefined;
                  if (previousStop) retryPermission = undefined;
                  return { references, previousStop, logPermission: (actor, message) => { night.write(actor, `${label} -> ${message}`); } };
                } });
              const outcome: Outcome = { key, target: name, sha, promptHash, ...decision };
              pending = (await step(decisionId, () => ({ outcome, diff: diff ?? null,
                writer: { ...settings.writer }, reviewer: { ...settings.reviewer } }))).result;
            }
            let anchor: string | undefined;
            const { result: outcome } = await step(identity, async () => {
              const from = pending.outcome.attempts.at(-1)?.review ? 'reviewer' : 'verifier';
              const { outcome, diff, writer, reviewer } = await requireStep<Pending>(read, await handoff(from, 'reporter', decisionId, identity));
              const ledger = openProofLedger(stateDir);
              try {
                const { count, latestHash } = recordVerdict(ledger, outcome, diff, writer, reviewer);
                anchor = `proof ledger: ${String(count)} entries; latest hash: ${latestHash ?? 'none'}`;
                log('ledger', anchor, 0);
              } finally { ledger.close?.(); }
              publishOutcome(stateDir, outcome, diff ?? undefined);
              return outcome;
            });
            if (anchor) {
              const reason = oneLine(outcome.review?.reason ?? '');
              const shortReason = reason.length > 120 ? `${reason.slice(0, 119).trimEnd()}…` : reason;
              night.write('system', withReason(`${label} -> ${outcome.verdict}`, shortReason));
              night.write('system', anchor);
            }
            outcomes.set(key, outcome);
            completedSteps.add(identity);
            await cover(outcome);
            unfinished.delete(key);
            await options.onResult?.(key, 'finished');
            failures = 0;
            needsReset = false;
          } catch (error) {
            if (completedSteps.has(identity)) throw error;
            if (error instanceof ModelInterruption && error.kind !== 'provider') {
              needsReset = false;
              const role = error.role === 'writer' || error.role === 'reviewer' ? error.role : undefined;
              const hasTime = settings.plan?.hasTime?.() ?? true;
              if (error.kind === 'permission' && !permission && hasTime) {
                const reason = error.message;
                unfinished.set(key, { key, error: reason, queued: true });
                await options.onResult?.(key, 'permission-requeued', reason, role, reason);
                night.write('system', `${label} -> put back in the queue once after a permission stop: ${reason}`);
                if (!options.queuedPermission) {
                  localPermission.set(key, { reason, ...(role ? { role } : {}) });
                  later.push(candidate);
                }
                continue;
              }
              const reason = error.kind === 'timeout' ? 'timed out' : error.kind === 'permission' && !hasTime
                ? `${error.message}; no time left to try again` : error.kind === 'deadline' && permission
                  ? `${permission.reason}; no time left to try again` : error.message;
              unfinished.set(key, { key, error: reason });
              if (error.kind !== 'deadline' || permission || !readable.roleLeftUnfinished) {
                night.write('system', `${label} -> unfinished: ${reason}`);
              }
              if (error.selected) await options.onResult?.(key, error.kind, reason, role, error.message, error.selected);
              else await options.onResult?.(key, error.kind, reason, role, error.message);
              if (error.kind === 'deadline') break;
              continue;
            }
            failures++;
            needsReset = true;
            const message = error instanceof Error ? error.message : String(error);
            unfinished.set(key, { key, error: message });
            await options.onResult?.(key, 'technical', message);
            if (!(error instanceof FailedStep) && !(error instanceof ModelInterruption)) {
              await journal.run([activity(`infrastructure:${identity}`, () => { throw new Error(message); })]);
            }
            const event = 'infrastructure failure; left unfinished';
            const duration = Date.now() - started;
            log(identity, event, duration, message);
            if (!readable.roleFailed) night.write('system', withReason(`${label} -> ${event}`, message), duration);
            if (failures >= 3) {
              throw new HuntTempFailure('Hunt stopped after three consecutive infrastructure failures.', [...outcomes.values()], { cause: error });
            }
          }
        }
        log('hunt', 'finished', Date.now() - start);
        for (const { identity, key } of candidates) {
          if (!completedSteps.has(identity) || outcomes.has(key)) continue;
          const outcome = await journal.completedResult(identity) as Outcome | undefined;
          if (outcome) outcomes.set(key, outcome);
        }
        return [...outcomes.values()];
      } finally {
        journal.close();
        for (const { key, error, queued } of unfinished.values()) log(key, queued ? 'queued for another try' : 'unfinished', 0, error);
        if (unfinished.size) report?.([...unfinished.values()]);
      }
    } finally {
      unlock();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const duration = Date.now() - start;
    log('hunt', 'failed', duration, message);
    night.write('system', withReason('hunt -> failed', message), duration);
    throw error;
  }
}
