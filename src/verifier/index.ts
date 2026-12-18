import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Runner } from '../scout/runner.js';
import { gitRunner, strykerConfig } from '../scout/setup.js';
import type { MutationReport, Survivor } from '../scout/survivors.js';
import { testFileFor } from '../writer/index.js';

export type FailedCheck = 'diff' | 'test' | 'mutant' | 'repeat' | 'suite';
export type Verification =
  | { verdict: 'accepted'; failedCheck: null; evidence: string }
  | { verdict: 'rejected'; failedCheck: FailedCheck; evidence: string };

export function mutantStatus(json: string, survivor: Survivor): string | undefined {
  const { files } = JSON.parse(json) as MutationReport;
  const file = Object.entries(files).find(([path]) => path.replaceAll('\\', '/') === survivor.file)?.[1];
  return file?.mutants.find(({ mutatorName, replacement, location: { start } }) =>
    mutatorName === survivor.mutatorName && replacement === survivor.replacement &&
    start.line === survivor.line && start.column === survivor.column)?.status;
}

function shortEvidence(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  return text.length > 2000 ? `…${text.slice(-2000)}` : text;
}

export async function verify(runner: Runner, packageDir: string, testCommand: string, survivor: Survivor,
  reportFile: string): Promise<Verification> {
  const git = gitRunner(runner);
  const cwd = packageDir;
  const testFile = testFileFor(survivor.file);
  const [command, ...args] = testCommand.trim().split(/\s+/);
  const test = (files: string[]) => runner.run({ command: command || 'npx', args: [...args, ...files], cwd });
  let failedCheck: FailedCheck = 'diff';
  try {
    const modified = await git(['diff', '--name-only', '--no-renames', '--relative', '-z', 'HEAD', '--', 'src'], cwd, true);
    const untracked = await git(['ls-files', '--others', '-z', '--', 'src'], cwd, true);
    const paths = (modified + untracked).split('\0').filter(Boolean);
    if (paths.length !== 1 || paths[0] !== testFile || modified === '') {
      throw new Error(`Expected only the tracked test ${testFile}; changed paths: ${JSON.stringify(paths)}.`);
    }

    failedCheck = 'test';
    await test([testFile]);

    failedCheck = 'mutant';
    rmSync(reportFile, { force: true });
    rmSync(join(cwd, 'node_modules', '.stryker-tmp'), { recursive: true, force: true });
    const line = String(survivor.line);
    try {
      await runner.run({ command: 'npx', args: ['--no-install', 'stryker', 'run', strykerConfig,
        '--mutate', `${survivor.file}:${line}-${line}`], cwd, env: { GS_STRYKER_REPORT: reportFile } });
    } finally {
      await git(['-c', 'core.autocrlf=false', 'restore', '--source=HEAD', '--staged', '--worktree', '--', survivor.file], cwd);
    }
    const status = mutantStatus(readFileSync(reportFile, 'utf8'), survivor);
    if (status !== 'Killed') throw new Error(`Exact mutant at ${survivor.file}:${line}:${String(survivor.column)} was ${status ?? 'not found'}.`);

    failedCheck = 'repeat';
    for (let run = 1; run <= 20; run++) {
      try { await test([testFile]); } catch (error) {
        throw new Error(`Run ${String(run)}/20 failed:\n${shortEvidence(error)}`, { cause: error });
      }
    }

    failedCheck = 'suite';
    await test([]);
    return { verdict: 'accepted', failedCheck: null, evidence: `Exact mutant at ${survivor.file}:${line}:${String(survivor.column)} was Killed; test passed on real code and all 20 repeat runs; full suite passed.` };
  } catch (error) {
    return { verdict: 'rejected', failedCheck, evidence: shortEvidence(error) };
  }
}
