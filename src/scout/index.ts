import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OmegaDurableTaskEpochReceipt, OmegaDurableTaskStepHandler } from '@future-agi/omega-core';
import type { ScoutSettings } from '../config.js';
import { activity, openScoutJournal } from '../journal.js';
import { makeBatches, matchingFiles, shortHash } from './batches.js';
import { normalizeCheckout, resetPackage, type Git } from './git.js';
import { acquireLock, waitForLock } from './lock.js';
import { createLog } from './log.js';
import { commandLockPath, createRunner, type Runner } from './runner.js';
import { parseSurvivors, summarizeSurvivors, type Survivor } from './survivors.js';
import { loadTarget } from './target.js';

const configs = ['stryker.gs.mjs', 'vitest.stryker.config.ts'] as const;

function assertSucceeded(receipt: OmegaDurableTaskEpochReceipt): void {
  const failed = receipt.steps.find(({ status }) => status === 'failed');
  if (failed) throw new Error(`${failed.stepId}: ${failed.error ?? 'activity failed'}`);
}

export async function runScout(projectDir: string, { stateDir, target: name }: ScoutSettings, runner: Runner = createRunner(stateDir)): Promise<number> {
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
      const git: Git = (args, cwd, fullStdout = false) => runner.run({ command: 'git', args, cwd, fullStdout });
      if (existsSync(worktree)) {
        const resetStart = Date.now();
        log('reset', 'started', 0);
        await resetPackage(git, packageDir);
        await normalizeCheckout(git, worktree);
        log('reset', 'finished', Date.now() - resetStart);
      }

      const remoteHead = await git(['ls-remote', '--exit-code', '--', target.repo, 'HEAD'], projectDir);
      // Git's pattern HEAD can match other refs ending in /HEAD too. Take only the exact ref.
      const sha = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD\r?$/m.exec(remoteHead)?.[1];
      if (!sha) throw new Error(`Could not read the HEAD commit of ${target.repo}.`);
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
        const templates = configs.map((file) => ({ file, content: readFileSync(join(projectDir, 'templates', `${file}.template`), 'utf8') }));
        // A resumed scan must pick up template changes without reinstalling dependencies or rerunning finished batches.
        const configStepId = `write-configs:${shortHash(JSON.stringify(templates))}`;
        const setup = [
          logged('prepare', async () => {
            if (!existsSync(worktree) || (await git(['rev-parse', 'HEAD'], worktree)).trim() !== sha) {
              const parent = dirname(worktree);
              const staging = join(parent, 'scout-cloning');
              mkdirSync(parent, { recursive: true });
              rmSync(staging, { recursive: true, force: true });
              await git(['clone', '-c', 'core.autocrlf=false', '--no-checkout', '--', target.repo, staging], parent);
              await git(['checkout', '--detach', sha], staging);
              rmSync(worktree, { recursive: true, force: true });
              renameSync(staging, worktree);
            }
            return { result: null };
          }),
          logged('install', async () => {
            // A killed addStryker can leave a manifest/lockfile pair half-written. Start this activity from HEAD.
            await git(['restore', '--source=HEAD', '--staged', '--worktree', '--', '.'], worktree);
            for (const line of [target.install, target.addStryker]) {
              const [command, ...args] = line.trim().split(/\s+/);
              if (!command) throw new Error('Empty target install command.');
              await runner.run({ command, args, cwd: packageDir });
            }
            return { result: null };
          }),
          logged(configStepId, () => {
            for (const { file, content } of templates) {
              writeFileSync(join(packageDir, file), content);
            }
            return { result: null };
          }),
        ];
        const prefix = await journal.run(setup);
        assertSucceeded(prefix);
        for (const step of prefix.steps) if (step.replayed) log(step.stepId, 'replayed', 0);
        // The manifest can change independently of the upstream SHA and replayed setup steps.
        const batches = makeBatches(matchingFiles(packageDir, target.mutate));
        const failedBatches: { id: string; files: string[]; error: string }[] = [];
        const collected: Survivor[] = [];
        const outcomes: string[] = [];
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
                args: ['--no-install', 'stryker', 'run', configs[0], '--mutate', files.join(',')],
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
            for (const survivor of outcome.result as Survivor[]) collected.push(survivor);
          }
        }
        const summaryId = `summary:${shortHash(JSON.stringify(outcomes))}`;
        const summary = logged(summaryId, () => {
          const survivors = summarizeSurvivors(collected);
          const partial = join(stateDir, 'survivors.json.tmp');
          writeFileSync(partial, JSON.stringify({ survivors, failedBatches }, null, 2) + '\n');
          renameSync(partial, join(stateDir, 'survivors.json'));
          return { result: survivors.length };
        });
        const receipt = await journal.run([summary]);
        assertSucceeded(receipt);
        if (receipt.steps[0]?.replayed) log(summaryId, 'replayed', 0);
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
