import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OmegaDurableTaskEpochReceipt, OmegaDurableTaskStepHandler } from '@future-agi/omega-core';
import type { ScoutSettings } from '../config.js';
import { activity, openScoutJournal } from '../journal.js';
import { makeBatches, matchingFiles, shortHash } from './batches.js';
import { resetPackage } from './git.js';
import { acquireLock, waitForLock } from './lock.js';
import { createLog } from './log.js';
import { commandLockPath, createRunner, type Runner } from './runner.js';
import { parseSurvivors, summarizeSurvivors, type Survivor } from './survivors.js';
import { loadTarget } from './target.js';

import { checkoutActivities, gitRunner, remoteCommit, resetCheckout, strykerConfig } from './setup.js';

function assertSucceeded(receipt: OmegaDurableTaskEpochReceipt): void {
  const failed = receipt.steps.find(({ status }) => status === 'failed');
  if (failed) throw new Error(`${failed.stepId}: ${failed.error ?? 'activity failed'}`);
}

export async function runScout(projectDir: string, { stateDir, target: name }: ScoutSettings, runner: Runner = createRunner(stateDir),
  pin: (head: () => Promise<string>) => Promise<string> = (head) => head()): Promise<number> {
  const log = createLog(projectDir);
  const start = Date.now();
  log('scout', 'started', 0);
  try {
    mkdirSync(stateDir, { recursive: true });
    const unlock = acquireLock(join(stateDir, 'scout-owner.sqlite'));
    try {
      // An orphaned command may still be in the worktree if only the Scout process died.
      const releaseCommandLock = await waitForLock(commandLockPath(stateDir));
      releaseCommandLock();
      const target = loadTarget(projectDir, name);
      const worktree = join(stateDir, 'work', name, 'scout');
      const packageDir = join(worktree, target.packageDir);
      const git = gitRunner(runner);
      await resetCheckout(git, worktree, packageDir, log);
      const sha = await pin(() => remoteCommit(git, target.repo, projectDir));
      const journal = await openScoutJournal(stateDir, `scout:${name}`, sha);
      const logged = (id: string, handler: OmegaDurableTaskStepHandler) => activity(id, async (context) => {
        const started = Date.now();
        log(id, 'started', 0);
        try {
          const result = await handler(context);
          log(id, 'finished', Date.now() - started);
          return result;
        } catch (error) {
          log(id, 'failed', Date.now() - started, error instanceof Error ? error.message : undefined);
          throw error;
        }
      });
      try {
        const reportDir = join(stateDir, 'reports', name, sha);
        const prefix = await journal.run(checkoutActivities(projectDir, worktree, packageDir, target, sha, git, runner, logged));
        assertSucceeded(prefix);
        for (const step of prefix.steps) if (step.replayed) log(step.stepId, 'replayed', 0);
        // The manifest can change independently of the upstream SHA and replayed setup steps.
        const batches = makeBatches(matchingFiles(packageDir, target.mutate));
        const failedBatches: { id: string; files: string[]; error: string }[] = [];
        const collected: Survivor[] = [];
        const outcomes: string[] = [];
        const batchIds: string[] = [];
        for (const { id, files } of batches) {
          // Omega stops at the first failed activity. Run each batch once per Scout invocation.
          const step = logged(id, async () => {
            mkdirSync(reportDir, { recursive: true });
            const filename = id.replaceAll(':', '-');
            const partial = join(reportDir, `${filename}.partial.json`);
            rmSync(partial, { force: true });
            rmSync(join(packageDir, 'node_modules', '.stryker-tmp'), { recursive: true, force: true });
            try {
              await runner.run({
                command: 'npx',
                args: ['--no-install', 'stryker', 'run', strykerConfig, '--mutate', files.join(',')],
                cwd: packageDir,
                env: { GS_STRYKER_REPORT: partial },
              });
              const result = parseSurvivors(readFileSync(partial, 'utf8'));
              renameSync(partial, join(reportDir, `${filename}.json`));
              return { result };
            } finally {
              rmSync(partial, { force: true });
            }
          });
          const [outcome] = (await journal.run([step])).steps;
          if (!outcome) throw new Error(`No journal result for ${id}.`);
          outcomes.push(outcome.idempotencyKey);
          if (outcome.status === 'failed') {
            failedBatches.push({ id, files, error: outcome.error ?? 'activity failed' });
            // A failed in-place Stryker run can leave mutations that would contaminate the next batch.
            await resetPackage(git, packageDir);
          } else {
            if (outcome.replayed) log(id, 'replayed', 0);
            batchIds.push(id);
            for (const survivor of outcome.result as Survivor[]) collected.push(survivor);
          }
        }
        const summaryId = `summary:${shortHash(JSON.stringify({ schema: 2, outcomes }))}`;
        const survivors = summarizeSurvivors(collected);
        const publish = () => {
          const partial = join(stateDir, 'survivors.json.tmp');
          writeFileSync(partial, JSON.stringify({ target: name, sha, survivors, failedBatches, batchIds }, null, 2) + '\n');
          renameSync(partial, join(stateDir, 'survivors.json'));
          return { result: survivors.length };
        };
        const summary = logged(summaryId, publish);
        const receipt = await journal.run([summary]);
        assertSucceeded(receipt);
        if (receipt.steps[0]?.replayed) {
          publish();
          log(summaryId, 'replayed', 0);
        }
        log('scout', failedBatches.length ? 'finished-with-failures' : 'finished', Date.now() - start);
        return receipt.steps.at(-1)?.result as number;
      } finally {
        journal.close();
      }
    } finally {
      unlock();
    }
  } catch (error) {
    log('scout', 'failed', Date.now() - start);
    throw error;
  }
}
