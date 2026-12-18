import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { JsonValue } from '@future-agi/omega-core';
import { activity, openScoutJournal, type ScoutJournal } from '../journal.js';
import { verifyLedger } from '../ledger.js';
import { acquireLock, waitForLock } from '../scout/lock.js';
import { createNightLog } from '../scout/log.js';
import { commandLockPath, createRunner, type CaptureRunner } from '../scout/runner.js';
import { survivorKey } from '../scout/survivors.js';
import { loadTarget } from '../scout/target.js';
import { verify } from '../verifier/index.js';
import { testFileFor } from '../writer/index.js';
import { combine, restoreCombined } from './combine.js';
import { headFor, prBody, prTitle, publishBranch, reproducibleCommit } from './delivery.js';
import { prepareShipper, shipInputs } from './prepare.js';
import { githubAccess, localRemote, type Fetch, type PullRequest } from './remote.js';
import type { ShipSettings } from './settings.js';

export type Gate = 'not-run' | 'pending' | 'passed' | 'failed' | 'no-verdict';
export type ShipResult = { file: string; head: string; sha: string | null; pr: PullRequest | null; gate: Gate;
  survivors: string[]; dropped: { key: string; reason: string }[]; error?: string };
export type ShipOptions = { runner?: CaptureRunner; fetcher?: Fetch; afterStep?: (id: string) => void };

type Plan = ReturnType<typeof shipInputs> & { date: string; ledgerHash: string; destination: string };
const nightPattern = /^\d{4}-\d{2}-\d{2}$/;

export function shipSteps(journal: ScoutJournal, afterStep?: ShipOptions['afterStep']) {
  return async <T extends JsonValue>(id: string, run: () => T | Promise<T>): Promise<T> => {
    const [step] = (await journal.run([activity(id, async () => ({ result: await run() }))])).steps;
    if (step?.status !== 'succeeded') throw new Error(`${id}: ${step?.error ?? step?.status ?? 'missing journal result'}`);
    if (!step.replayed) afterStep?.(id);
    return step.result as T;
  };
}

export async function runShip(projectDir: string, settings: ShipSettings, options: ShipOptions = {}): Promise<ShipResult[]> {
  const { stateDir, target: name } = settings;
  const runner = options.runner ?? createRunner(stateDir);
  const target = loadTarget(projectDir, name);
  const fetcher = options.fetcher ?? fetch;
  const github = settings.mode === 'github' ? await githubAccess(settings, target.repo, fetcher) : undefined;
  const destination = settings.mode === 'github' ? `github:${settings.repo.toLowerCase()}` : 'local';
  mkdirSync(stateDir, { recursive: true });
  // Share Hunt's ownership lock: state, ledger and command workers have one owner.
  const unlock = acquireLock(join(stateDir, 'hunt-owner.sqlite'));
  try {
    const releaseCommandLock = await waitForLock(commandLockPath(stateDir));
    releaseCommandLock();
    const log = createNightLog(projectDir);
    const pointer = join(stateDir, `ship-${name}.pending`);
    const night = existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : log.date;
    if (!nightPattern.test(night)) throw new Error('Invalid pending shipping night.');
    const journal = await openScoutJournal(stateDir, `ship:${name}`, night);
    try {
      const step = shipSteps(journal, options.afterStep);
      const completed = await journal.completedResult('finished') as ShipResult[] | undefined;
      if (completed) { rmSync(pointer, { force: true }); return completed; }
      let plan = await journal.completedResult('plan') as Plan | undefined;
      if (!plan) {
        const inputs = shipInputs(stateDir, name);
        if (!inputs.files.length) { rmSync(pointer, { force: true }); return []; }
        // Persist the pending night before the first journaled effect, even across noon.
        writeFileSync(`${pointer}.tmp`, night);
        renameSync(`${pointer}.tmp`, pointer);
        plan = await step('plan', () => {
          const { latestHash } = verifyLedger(stateDir);
          if (!latestHash) throw new Error('The proof ledger is empty.');
          return { ...inputs, date: new Date().toISOString(), destination, ledgerHash: latestHash };
        });
      }
      if (plan.destination !== destination) throw new Error('Resume this shipping night with its original destination.');
      const { sha: base, date, ledgerHash, files } = plan;
      const { worktree, packageDir, git } = await prepareShipper(projectDir, stateDir, name, target, base, runner, journal);
      const remote = github ? github(worktree, runner) : await localRemote(stateDir, name, worktree, runner);
      const results: ShipResult[] = [];
      for (const { file, proposals } of files) {
        const head = headFor(night, file);
        const at = (id: string) => `${id}:${file}`;
        const first = proposals[0]?.claims[0];
        if (!first) throw new Error('Shipping plan contains an empty proposal.');
        const combined = await step(at('combined'), () => combine(runner, worktree, target.packageDir, target.testCommand, first, proposals));
        const result: ShipResult = { file, head, sha: null, pr: null, gate: 'not-run', survivors: combined.claims.map(survivorKey), dropped: combined.dropped };
        results.push(result);
        if (!combined.patch) continue;
        const verified = await step(at('verified'), async () => {
          const [primary, ...claims] = combined.claims;
          if (!primary) throw new Error('Combined patch has no survivor claims.');
          await restoreCombined(git, worktree, target.packageDir, combined.patch);
          const verification = await verify(runner, packageDir, target.testCommand, primary,
            join(stateDir, `ship-${name}-mutation.json`), combined.baseline, claims, true);
          if (verification.verdict === 'rejected') return { sha: null, error: `${verification.failedCheck}: ${verification.evidence}` };
          const path = posix.join(target.packageDir.replaceAll('\\', '/'), testFileFor(file));
          return { sha: await reproducibleCommit(runner, worktree, path, base, date, prTitle(file)), error: null };
        });
        if (!verified.sha) { result.error = verified.error ?? 'Verification failed.'; continue; }
        const sha = verified.sha;
        result.sha = sha;
        const conflict = await step(at('pushed'), () => publishBranch(remote, head, sha));
        if (conflict) { result.error = conflict; continue; }
        const opened = await step(at('pr-opened'), async () => {
          if (await remote.branch(head) !== sha) return { pr: null, error: `The remote branch ${head} changed before PR creation.` };
          const pr = await remote.find(head) ?? await remote.open(head, prTitle(file), prBody(combined, ledgerHash, settings.mode));
          return { pr, error: null };
        });
        if (!opened.pr) { result.error = opened.error; continue; }
        result.pr = opened.pr;
        result.gate = await step(at('gate-result'), () => settings.mode === 'local' ? 'not-run' : 'pending');
        await step(at('labelled'), () => null);
        log.write('shipper', `${file} -> ${result.pr.number === null ? 'local PR' : `PR #${String(result.pr.number)}`} opened, ${result.gate === 'not-run' ? 'SonarQube not run' : 'SonarQube pending'}`);
      }
      const finished = await step('finished', () => results);
      rmSync(pointer, { force: true });
      return finished;
    } finally { journal.close(); }
  } finally { unlock(); }
}
