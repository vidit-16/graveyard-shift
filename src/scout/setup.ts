import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { OmegaDurableTaskStepDefinition, OmegaDurableTaskStepHandler } from '@future-agi/omega-core';
import { makeTempDir } from '../temp-dir.js';
import { shortHash } from './batches.js';
import { normalizeCheckout, resetPackage, type Git } from './git.js';
import type { Log } from './log.js';
import { strykerTimeout } from './processes.js';
import type { Runner } from './runner.js';
import type { Target } from './target.js';

const strykerConfig = 'stryker.gs.mjs';
const configs = [strykerConfig, 'vitest.stryker.config.ts'];
export const commitPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export async function runStryker(runner: Runner, cwd: string, mutate: string, report: string) {
  const modules = join(cwd, 'node_modules');
  mkdirSync(modules, { recursive: true });
  const scratch = makeTempDir(join(modules, '.stryker-tmp-'));
  try {
    await runner.run({ command: 'npx', args: ['--no-install', 'stryker', 'run', strykerConfig, '--mutate', mutate],
      cwd, timeoutMs: strykerTimeout, env: { GS_STRYKER_REPORT: report, GS_STRYKER_TEMP_DIR: `node_modules/${basename(scratch.path)}` } });
  } finally { await scratch.cleanup(); }
}

export function gitRunner(runner: Runner): Git {
  return (args, cwd, fullStdout = false) => runner.run({ command: 'git', args, cwd, fullStdout });
}

export async function remoteCommit(git: Git, repo: string, cwd: string): Promise<string> {
  const remoteHead = await git(['ls-remote', '--exit-code', '--', repo, 'HEAD'], cwd);
  // Git's pattern HEAD can also match refs ending in /HEAD.
  const sha = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD\r?$/m.exec(remoteHead)?.[1];
  if (!sha) throw new Error(`Could not read the HEAD commit of ${repo}.`);
  return sha;
}

/** Without its own `.git` a leftover folder is not a checkout: Git run in it could find a repository around the state directory. */
export const hasCheckout = (worktree: string) => existsSync(join(worktree, '.git'));

export async function resetCheckout(git: Git, worktree: string, packageDir: string, log: Log, srcOnly = false): Promise<void> {
  if (!hasCheckout(worktree)) return;
  const start = Date.now();
  log('reset', 'started', 0);
  await resetPackage(git, worktree, packageDir, srcOnly);
  await normalizeCheckout(git, worktree);
  log('reset', 'finished', Date.now() - start);
}

export function readTemplate(projectDir: string, name: string): string {
  return readFileSync(join(projectDir, 'templates', name), 'utf8').replaceAll('\r\n', '\n');
}

export async function installTarget(runner: Runner, target: Target, cwd: string) {
  for (const line of [target.install, target.addStryker]) {
    const [command, ...args] = line.trim().split(/\s+/);
    if (!command) throw new Error('Empty target install command.');
    await runner.run({ command, args, cwd });
  }
}

export function testConfigs(projectDir: string) {
  return configs.map((file) => ({ file, content: readTemplate(projectDir, `${file}.template`) }));
}

export function checkoutActivities(projectDir: string, worktree: string, packageDir: string, target: Target,
  sha: string, git: Git, runner: Runner, logged: (id: string, handler: OmegaDurableTaskStepHandler) => OmegaDurableTaskStepDefinition) {
  const templates = testConfigs(projectDir);
  return [
    logged('prepare', async () => {
      if (!hasCheckout(worktree) || (await git(['rev-parse', 'HEAD'], worktree)).trim() !== sha) {
        const parent = dirname(worktree);
        mkdirSync(parent, { recursive: true });
        const staging = makeTempDir(`${worktree}-cloning-`);
        const checkout = join(staging.path, 'checkout');
        try {
          await git(['clone', '-c', 'core.autocrlf=false', '--no-checkout', '--', target.repo, checkout], parent);
          await git(['checkout', '--detach', sha], checkout);
          // Two renames, so that a killed run leaves this path complete or absent, never half-deleted.
          if (existsSync(worktree)) renameSync(worktree, join(staging.path, 'old'));
          renameSync(checkout, worktree);
        } finally { await staging.cleanup(); }
      }
      return { result: null };
    }),
    logged('install', async () => {
      // A killed addStryker can leave a manifest/lockfile pair half-written.
      await git(['restore', '--source=HEAD', '--staged', '--worktree', '--', '.'], worktree);
      await installTarget(runner, target, packageDir);
      return { result: null };
    }),
    // Refresh changed templates without reinstalling dependencies or rerunning batches.
    logged(`write-configs:${shortHash(JSON.stringify(templates))}`, () => {
      for (const { file, content } of templates) writeFileSync(join(packageDir, file), content);
      return { result: null };
    }),
  ];
}
