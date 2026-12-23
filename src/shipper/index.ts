import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { JsonValue } from '@future-agi/omega-core';
import { parseHuntSettings, type HuntSettings } from '../config.js';
import { activity, type ScoutJournal } from '../journal.js';
import { openProofLedger, recordShipment, verifyLedger } from '../ledger.js';
import { huntMailbox } from '../mailbox.js';
import type { RemoteAccount } from '../night/attention.js';
import { acquireLock, waitForLock } from '../scout/lock.js';
import { createLog, createNightLog } from '../scout/log.js';
import { commandLockPath, createRunner, type CaptureRunner } from '../scout/runner.js';
import { survivorKey, survivorLabels } from '../scout/survivors.js';
import { loadTarget } from '../scout/target.js';
import { verify } from '../verifier/index.js';
import { ModelInterruption } from '../tirion.js';
import { testFileFor } from '../writer/index.js';
import { combine, restoreCombined } from './combine.js';
import { addedLines, fileLabel, headFor, prBody, publishBranch, reproducibleCommit, shipAuthor } from './delivery.js';
import { nextBatch } from './batch.js';
import { shortHash } from '../scout/batches.js';
import { leftOutNote, prepareShipper, shipInputs } from './prepare.js';
import { githubAccess, isRemoteRefusal, localRemote, type Fetch, type PullRequest } from './remote.js';
import { reviewRepair, revise } from './repair.js';
import type { ShipSettings } from './settings.js';
import { gateClock, gateWait, shortGateNote, sonarCloud, type GateClock } from './sonar.js';

export type Gate = 'not-run' | 'passed' | 'failed' | 'no-verdict';
export type ShipResult = { file: string; head: string; sha: string | null; pr: PullRequest | null; gate: Gate;
  survivors: string[]; dropped: { key: string; reason: string }[]; error?: string };
export type ShipOptions = { runner?: CaptureRunner; fetcher?: Fetch; afterStep?: (id: string) => void;
  clock?: GateClock; agentSettings?: () => HuntSettings; night?: string;
  recordTime?: (sample: import('../night/time.js').Timing) => Promise<void>;
  skipBatches?: ReadonlySet<string>; onDeferred?: (epoch: string) => void;
  prior?: { excluded: ReadonlySet<string>; closed: ReadonlySet<string> };
  onAccess?: (service: RemoteAccount, operation: string, reason?: string) => Promise<void> };

export class ShipTempFailure extends Error {
  readonly exitCode = 75;

  constructor(readonly results: ShipResult[], failures: readonly string[]) {
    super(`Shipping left unfinished; retry this batch.\n${failures.join('\n')}`);
  }
}

class ShipStepFailure extends Error {}
const nightPattern = /^\d{4}-\d{2}-\d{2}$/;

export function shipSteps(journal: ScoutJournal, afterStep?: ShipOptions['afterStep']) {
  return async <T extends JsonValue>(id: string, run: () => T | Promise<T>): Promise<T> => {
    let interruption: ModelInterruption | undefined;
    const [step] = (await journal.run([activity(id, async () => {
      try { return { result: await run() }; }
      catch (error) {
        if (error instanceof ModelInterruption) interruption = error;
        throw error;
      }
    })]).catch((cause: unknown) => {
      throw interruption ?? new ShipStepFailure(`${id}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    })).steps;
    if (interruption) throw interruption;
    if (step?.status !== 'succeeded') throw new ShipStepFailure(`${id}: ${step?.error ?? step?.status ?? 'missing journal result'}`);
    if (!step.replayed) afterStep?.(id);
    return step.result as T;
  };
}

export async function runShip(projectDir: string, settings: ShipSettings, options: ShipOptions = {}): Promise<ShipResult[]> {
  const { stateDir, target: name } = settings;
  const runner = options.runner ?? createRunner(stateDir);
  const target = loadTarget(projectDir, name);
  const fetcher = options.fetcher ?? fetch;
  const clock = options.clock ?? gateClock;
  const sonar = settings.mode === 'github' ? sonarCloud(settings, fetcher, clock) : null;
  const destination = settings.mode === 'github' ? `github:${settings.repo.toLowerCase()}` : 'local';
  const configuration = shortHash(JSON.stringify([target, settings.mode === 'github' ? settings.sonarProject : null]));
  mkdirSync(stateDir, { recursive: true });
  // Share Hunt's ownership lock: state, ledger and command workers have one owner.
  const unlock = acquireLock(join(stateDir, 'hunt-owner.sqlite'));
  try {
    const releaseCommandLock = await waitForLock(commandLockPath(stateDir));
    releaseCommandLock();
    const pointer = join(stateDir, `ship-${name}.pending`);
    const pending = existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : undefined;
    if (pending !== undefined && !nightPattern.test(pending)) throw new Error('Invalid pending shipping night.');
    let log = createNightLog(projectDir, pending ?? options.night, options.night ? name : undefined);
    const keepPending = Boolean(options.skipBatches?.size);
    let batch = await nextBatch(stateDir, name, log.date, destination, options.skipBatches);
    if (pending && !batch.plan && !keepPending) {
      // A process may have stopped after recording finished but before clearing the pointer.
      const today = createNightLog(projectDir, options.night, options.night ? name : undefined);
      if (today.date !== pending) {
        batch.journal.close();
        rmSync(pointer, { force: true });
        log = today;
        batch = await nextBatch(stateDir, name, log.date, destination);
      }
    }
    const { journal, epoch, number: batchNumber } = batch;
    try {
      const step = shipSteps(journal, options.afterStep);
      let { plan } = batch;
      if (plan && (plan.destination !== destination || plan.configuration !== configuration)) {
        throw new Error('Resume this shipping batch with its original target, destination and SonarCloud project.');
      }
      const { leftOut, ...inputs } = plan ? { ...plan, leftOut: [] } : shipInputs(stateDir, name, destination, batch.attempted, options.prior);
      for (const file of leftOut) await step(`left-out:${file}`, () => { log.write('shipper', leftOutNote(file)); return null; });
      if (!inputs.files.length) { if (!keepPending) rmSync(pointer, { force: true }); return []; }
      const access = async <T>(service: RemoteAccount, operation: string, action: () => Promise<T>) => {
        let result: T;
        try { result = await action(); }
        catch (error) {
          if (error instanceof Error) await options.onAccess?.(service, operation, error.message);
          throw error;
        }
        await options.onAccess?.(service, operation);
        return result;
      };
      const github = settings.mode === 'github' ? await access('GitHub', 'access', () => githubAccess(settings, target.repo, fetcher)) : undefined;
      const events = createLog(projectDir, 'ship');
      const night = log.date;
      if (!plan) {
        // Persist the pending night before the first journaled effect, even across noon.
        writeFileSync(`${pointer}.tmp`, night);
        renameSync(`${pointer}.tmp`, pointer);
        plan = await step('plan', () => {
          const { latestHash } = verifyLedger(stateDir);
          if (!latestHash) throw new Error('The proof ledger is empty.');
          return { ...inputs, date: new Date().toISOString(), author: shipAuthor, destination, configuration, ledgerHash: latestHash };
        });
      }
      const { sha: base, date, author, ledgerHash, files, labels } = plan;
      const { worktree, packageDir, git } = await prepareShipper(projectDir, stateDir, name, target, base, runner, journal, options.afterStep);
      const remote = github ? github(worktree, runner) : await localRemote(stateDir, name, worktree, runner);
      const results: ShipResult[] = [];
      const failures: string[] = [];
      const failedSteps = new Set((await journal.failedSteps()).map(({ stepId }) => stepId));
      let consecutive = 0;
      const deferred: string[] = [];
      for (const { file, proposals, title, repairTitle } of files) {
        if (consecutive >= 3) break;
        let head = headFor(night, file, 1);
        const label = fileLabel(file);
        const at = (id: string) => `${id}:${file}`;
        let checked = false;
        const check = async <T extends JsonValue>(id: string, action: () => Promise<T>) => {
          const stepId = at(id);
          let refusal: Error | undefined;
          try {
            return await step(stepId, async () => {
              checked = true;
              const start = clock.now();
              try {
                const remoteAction = /^(?:delivery-head|pushed|pr-opened|repair-pushed|labelled|gate-issues)$/.test(id);
                return await (github && remoteAction ? access('GitHub', stepId, action) : action());
              } catch (error) {
                // The journal keeps the sanitized message, not the original error type.
                if (isRemoteRefusal(error)) refusal = error;
                throw error;
              } finally {
                await options.recordTime?.({ role: 'shipping', delivery: `${epoch}:${file}`,
                  keys: proposals.flatMap(({ claims }) => claims.map(survivorKey)), elapsedMs: clock.now() - start });
              }
            });
          } catch (error) {
            if (error instanceof ModelInterruption) {
              const reason = `${label}: repair unfinished (${error.kind === 'timeout' ? 'timed out' : error.message})`;
              deferred.push(reason);
              await step(`repair-deferred:${randomUUID()}`, () => reason);
              log.write('shipper', reason);
              return undefined;
            }
            if (!(error instanceof ShipStepFailure)) throw error;
            if (refusal) {
              log.write('shipper', `${label} -> ${id}: ${refusal.message}; left unfinished`);
              throw new Error(`${stepId}: ${refusal.message}`, { cause: error });
            }
            consecutive++;
            const summary = `${label} -> ${id}: ${error.message.slice(stepId.length + 2)}; left unfinished`;
            failures.push(summary);
            log.write('shipper', summary);
            return undefined;
          }
        };
        const first = proposals[0]?.claims[0];
        if (!first) throw new Error('Shipping plan contains an empty proposal.');
        const sourceFor = (proposal: typeof proposals[number]) => proposal.source ?? `plan#${proposal.key}`;
        const primaryKeys = new Map(proposals.map((proposal) => [sourceFor(proposal), proposal.claims[0] && survivorKey(proposal.claims[0])]));
        const labelFor = survivorLabels(proposals.flatMap(({ claims }) => claims), true);
        const handoff = huntMailbox(stateDir, name, epoch, file, (id, event) => { events(id, event, 0); },
          (from, to, source) => {
            if (to === 'reporter') return;
            const key = primaryKeys.get(source);
            log.write(`${from} → ${to}`, key ? labelFor(key) : label);
          }, 'ship');
        const combined = await check('combined', async () => {
          for (const proposal of proposals) await handoff('reviewer', 'shipper', sourceFor(proposal), at('combined'));
          return combine(runner, worktree, target.packageDir, target.testCommand, first, proposals);
        });
        if (!combined) continue;
        await step(at('combined-log'), () => {
          const tests = combined.testCount ?? combined.accepted.length;
          const survivors = combined.claims.length;
          log.write('shipper', `${label} -> ${String(tests)} ${tests === 1 ? 'test' : 'tests'} combined, ${String(survivors)} ${survivors === 1 ? 'survivor' : 'survivors'} killed`);
          return null;
        });
        const result: ShipResult = { file, head, sha: null, pr: null, gate: 'not-run', survivors: combined.claims.map(survivorKey), dropped: combined.dropped };
        const finishFile = () => {
          if (checked) consecutive = 0;
          results.push(result);
        };
        if (!combined.patch) { finishFile(); continue; }
        const verified = await check('verified', async () => {
          const [primary, ...claims] = combined.claims;
          if (!primary) throw new Error('Combined patch has no survivor claims.');
          await restoreCombined(git, worktree, target.packageDir, combined.patch);
          const verification = await verify(runner, packageDir, target.testCommand, primary,
            join(stateDir, `ship-${name}-mutation.json`), combined.baseline, claims, true);
          if (verification.verdict === 'rejected') return { sha: null, error: `${verification.failedCheck}: ${verification.evidence}` };
          const path = posix.join(target.packageDir.replaceAll('\\', '/'), testFileFor(file));
          return { sha: await reproducibleCommit(runner, worktree, path, base, { author, date, message: title }), error: null,
            addedTests: verification.addedTests ?? null, addedLines: addedLines(combined.patch) };
        });
        if (!verified) continue;
        if (!verified.sha) {
          const reason = verified.error ?? 'The combined patch failed final verification.';
          result.error = reason;
          result.dropped = [...combined.dropped, ...combined.accepted.map((key) => ({ key, reason }))];
          finishFile();
          continue;
        }
        let sha = verified.sha;
        const selected = await check('delivery-head', async () => {
          // Old in-flight batches already published their numbered head.
          if (await journal.completedResult(at('pushed')) !== undefined || failedSteps.has(at('pushed'))) return headFor(night, file, batchNumber);
          for (let suffix = 1; ; suffix++) {
            const candidate = headFor(night, file, suffix);
            const current = await remote.branch(candidate);
            if (current === null || current === sha) return candidate;
          }
        });
        if (!selected) continue;
        head = result.head = selected;
        result.sha = sha;
        const pushed = await check('pushed', () => publishBranch(remote, head, sha));
        if (pushed === undefined) continue;
        if (pushed) { result.error = pushed; finishFile(); continue; }
        await step(at('push-log'), () => { log.write('shipper', `${label} -> pushed ${head}`); return null; });
        const opened = await check('pr-opened', async () => {
          if (await remote.branch(head) !== sha) return { pr: null, error: `The remote branch ${head} changed before PR creation.` };
          const existing = await remote.find(head);
          if (existing) return { pr: existing, error: null, reused: true };
          if (remote.findChange) {
            const path = posix.join(target.packageDir.replaceAll('\\', '/'), testFileFor(file));
            const blob = (await git(['rev-parse', `${sha}:${path}`], worktree)).trim();
            const hunk = combined.patch.indexOf('\n@@ ');
            const patch = hunk < 0 ? '' : combined.patch.slice(hunk + 1).replace(/\r?\n$/, '');
            const match = await remote.findChange({ base, path, blob, patch });
            if (match) return { pr: match.pr, error: null, reused: true, match };
          }
          return { pr: await remote.open(head, title, prBody(combined, ledgerHash, settings.mode, labels)), error: null, reused: false };
        });
        if (!opened) continue;
        if (!opened.pr) { result.error = opened.error; finishFile(); continue; }
        const { pr } = opened;
        result.pr = pr;
        const match = 'match' in opened ? opened.match : undefined;
        if (match) {
          head = result.head = match.head;
          sha = result.sha = match.sha;
        }
        const number = pr.number;
        const judge = async () => {
          if (!sonar || number === null) {
            await step(at('gate-result'), () => 'not-run');
            await step(at('labelled'), () => null);
            return;
          }
          const pollingBudget = async () => {
            const { wait, announce } = await gateWait(stateDir, name, options.night);
            if (announce) await step('short-gate-wait', () => { log.write('shipper', shortGateNote); return shortGateNote; });
            return wait;
          };
          const poll = async (prefix: string, commit: string) => {
            const wait = await pollingBudget();
            const deadline = await step(at(`${prefix}gate-deadline`), () => clock.now() + wait);
            const id = `${prefix}gate-result`;
            return check(id, async () => {
              if (await access('GitHub', at(id), () => remote.branch(head)) !== commit) {
                return { verdict: 'no-verdict' as const, noAnalysis: false, changed: true };
              }
              // Downtime between attempts must not turn an outage into a completed no-verdict.
              const until = failedSteps.has(at(id)) ? clock.now() + wait : deadline;
              return { ...await access('SonarQube', at(id), () => sonar.gate(number, commit, until)), changed: false };
            });
          };
          const initial = await poll('', sha);
          if (!initial) return false;
          if (initial.noAnalysis) await pollingBudget();
          result.gate = initial.verdict;
          if (initial.changed) { result.error = `The remote branch ${head} changed before analysis.`; return; }
          let gateReason = 'reason' in initial ? initial.reason : undefined;
          if (result.gate === 'failed' && match && !match.sameBase) {
            result.error = 'The reused PR has a different base; repair needs verification on that base.';
          } else if (result.gate === 'failed') {
            const feedback = await check('gate-issues', async () => {
              if (await remote.branch(head) !== sha) return { issues: [], error: `The remote branch ${head} changed before issue collection.` };
              const issues = settings.mode === 'github' && settings.sonarToken
                ? await access('SonarQube', at('gate-issues'), () => sonar.issues(number)) : await sonar.issues(number);
              return { issues, error: null };
            });
            if (!feedback) return false;
            if (feedback.error) result.error = feedback.error;
            else {
              const agent = await step(at('repair-settings'), () => {
                try {
                  const { stateDir, target, writer, reviewer, effort, bugEffort, tirionBin } = options.agentSettings?.() ?? parseHuntSettings(process.env, projectDir);
                  return { stateDir, target, writer, reviewer, effort, bugEffort, tirionBin };
                } catch { return null; }
              });
              if (!agent) result.error = 'Configure the Writer and Reviewer to repair SonarQube issues.';
              else {
                const planCall = options.agentSettings?.().plan;
                const logPermission: import('../tirion.js').PermissionLog = (role, message) => { log.write(role, `${label} gate repair -> ${message}`); };
                const ctx = { runner, git, projectDir, worktree, target, combined, logPermission, settings: planCall ? { ...agent, plan: planCall } : agent,
                  artifactDir: join(stateDir, 'repairs', name, epoch, shortHash(file)) };
                const repair = await check('repair-written', async () => {
                  if (match) await remote.fetchHead(head, sha);
                  await handoff('shipper', 'writer', at('gate-issues'), at('repair-written'));
                  return revise(ctx, feedback.issues).catch((error: unknown) => {
                    if (error instanceof ModelInterruption && ['permission', 'request'].includes(error.kind)) return { patch: null, error: error.message };
                    throw error;
                  });
                });
                if (!repair) return false;
                if (repair.patch) {
                  const patch = repair.patch;
                  const revised = await check('repair-verified', () => reviewRepair(ctx, patch, sha, { author, date, message: repairTitle },
                    'model' in repair ? repair.model : undefined).catch((error: unknown) => {
                    if (error instanceof ModelInterruption && ['permission', 'request'].includes(error.kind)) return { sha: null, error: error.message };
                    throw error;
                  }));
                  if (!revised) return false;
                  if (revised.sha) {
                    const revision = revised.sha;
                    const error = await check('repair-pushed', () => publishBranch(remote, head, revision, sha));
                    if (error === undefined) return false;
                    if (error) { result.error = error; return; }
                    await step(at('repair-push-log'), () => { log.write('shipper', `${label} -> pushed a repair to ${head}`); return null; });
                    result.sha = revision;
                    const final = await poll('repair-', revision);
                    if (!final) return false;
                    result.gate = final.verdict;
                    gateReason = 'reason' in final ? final.reason : undefined;
                    if (final.changed) { result.error = `The remote branch ${head} changed before analysis.`; return; }
                  } else if (revised.error) result.error = revised.error;
                } else if (repair.error) result.error = repair.error;
              }
            }
          }
          if (result.gate !== 'passed' && gateReason) result.error = [gateReason, result.error].filter(Boolean).join(' ');
          const labelError = await check('labelled', async () => {
            if (await remote.branch(head) !== result.sha) return `The remote branch ${head} changed before labelling.`;
            await remote.label(pr, result.gate === 'passed' ? 'sonarqube-passed' : 'needs-you');
            return null;
          });
          if (labelError === undefined) return false;
          if (labelError) result.error = labelError;
        };
        if (await judge() === false) continue;
        finishFile();
        const shipment = await step(at('shipment'), () => result);
        Object.assign(result, shipment);
        await step(at('reported'), async () => {
          await handoff('shipper', 'reporter', at('shipment'), at('reported'));
          const ledger = openProofLedger(stateDir);
          try {
            const anchor = recordShipment(ledger, name, destination, shipment, base);
            const gate = shipment.gate === 'not-run' ? 'not run' : shipment.gate === 'no-verdict' ? 'has no verdict' : shipment.gate;
            log.write('shipper', `${label} -> ${number === null ? 'local PR' : `PR #${String(number)}`} ${opened.reused ? 'reused' : 'opened'}, SonarQube ${gate}${shipment.error ? `; needs you: ${shipment.error}` : ''}`);
            events(at('reported'), `proof ledger: ${String(anchor.count)} entries; latest hash: ${anchor.latestHash ?? 'none'}`, 0);
            return anchor;
          } finally { ledger.close?.(); }
        });
      }
      if (failures.length) throw new ShipTempFailure(results, failures);
      if (deferred.length) { options.onDeferred?.(epoch); return results; }
      const finished = await step('finished', () => results);
      if (!keepPending) rmSync(pointer, { force: true });
      return finished;
    } finally { journal.close(); }
  } finally { unlock(); }
}
