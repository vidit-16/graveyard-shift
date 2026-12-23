import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathRedactor, redactLocalPaths } from '../local-paths.js';
import type { Git } from '../scout/git.js';
import { CommandTimeout } from '../scout/processes.js';
import type { CaptureRunner } from '../scout/runner.js';
import { installTarget, testConfigs } from '../scout/setup.js';
import type { Target } from '../scout/target.js';
import { copyTrackedFiles } from '../scout/tracked.js';
import { makeTempDir } from '../temp-dir.js';
import { diffProblem } from './diff.js';
import { testReport, testRequest, timeoutEvidence } from './index.js';
import { testContentProblem } from './test-policy.js';

export type RunReceipt = { command: string; exitCode: number | null; output: string; result: 'reproduced' | 'not-reproduced' | 'invalid' };

const trimmed = (text: string) => text.trim().slice(0, 4000).trimEnd();

export async function reproduce(runner: CaptureRunner, git: Git, projectDir: string, worktree: string,
  target: Target, testFile: string, example: string): Promise<{ receipt?: RunReceipt; problem?: string }> {
  const code = example.replace(/\r\n|[\r\u2028\u2029]/g, '\n');
  const copy = makeTempDir(join(tmpdir(), 'gs-repro-'));
  const cwd = join(copy.path, target.packageDir);
  const patch = `@@ -0,0 +1 @@\n${code.split('\n').map((line) => `+${line}`).join('\n')}`;
  try {
    await copyTrackedFiles(git, worktree, copy.path);
    mkdirSync(cwd, { recursive: true });
    const problem = diffProblem(patch) ?? testContentProblem(patch, cwd, testFile);
    if (problem) return { problem };
    // Install into the copy rather than linking back to a live node_modules tree.
    // Set up before placing model-produced code where a lifecycle script could see it.
    await installTarget(runner, target, cwd);
    for (const { file, content } of testConfigs(projectDir)) writeFileSync(join(cwd, file), content);
    const installedProblem = testContentProblem(patch, cwd, testFile);
    if (installedProblem) return { problem: installedProblem };
    const path = join(cwd, testFile);
    mkdirSync(dirname(path), { recursive: true });
    // Use the sibling filename because a target may only discover tests with that basename.
    writeFileSync(path, `${code}\n`);
    const report = testReport(cwd, testFile);
    // The JSON reporter identifies failed assertions; the default reporter includes their actual/expected diff.
    const request = testRequest(cwd, target.testCommand, ['--reporter=default', ...report.args]);
    const command = [request.command, ...request.args].join(' ');
    const run = await runner.capture(request).catch((error: unknown) => {
      if (error instanceof CommandTimeout) return error;
      throw error;
    });
    if (run instanceof CommandTimeout) {
      // Even if a failed assertion was reported before the time was up, this is not a reproduced bug.
      const output = timeoutEvidence(run);
      return { receipt: { command, exitCode: null, output, result: 'invalid' }, problem: output };
    }
    const { code: exitCode, signal, cutOff, stdout, stderr } = run;
    const reportData = report.exists() ? report.read() : undefined;
    let result: RunReceipt['result'] = 'invalid';
    if (!cutOff && !signal && reportData) {
      const { passed, failed, assertionErrors } = reportData;
      if (exitCode === 0 && passed.length && !failed) result = 'not-reproduced';
      else if (exitCode === 1 && failed && failed === assertionErrors.length) result = 'reproduced';
    }
    const redactCopy = pathRedactor(copy.path, '<temp copy>');
    const captured = [reportData?.failure.split('\n', 2).join('\n'), stderr, stdout].filter(Boolean).join('\n');
    const output = trimmed(redactLocalPaths(redactCopy(captured))) || 'No test output.';
    const receipt = { command, exitCode, output, result };
    return result === 'invalid'
      ? { receipt, problem: 'The reproduction must run a Vitest assertion; it did not complete with a passing test or a failing assertion.' }
      : { receipt };
  } finally { await copy.cleanup(); }
}
