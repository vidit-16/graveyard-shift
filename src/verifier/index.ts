import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { maxListLength, splitToFit } from '../scout/batches.js';
import { CommandTimeout, testTimeout } from '../scout/processes.js';
import type { Runner } from '../scout/runner.js';
import { gitRunner, runStryker } from '../scout/setup.js';
import { survivorKey, type MutationReport, type Survivor } from '../scout/survivors.js';
import { testFileFor } from '../writer/index.js';
import { diffProblem } from './diff.js';
import { testContentProblem } from './test-policy.js';

export type FailedCheck = 'diff' | 'test' | 'mutant' | 'repeat' | 'suite';
export const verifierChecks = {
  baseline: 'Capture the passing tests before the Writer edits.',
  diff: 'Only allowed additions to the tracked sibling test file.',
  test: 'The test file passes on the current code and new tests make assertions.',
  regression: 'Every previously passing test still passes and at least one new test passes.',
  mutant: 'The exact survivor is killed.',
  repeat: 'The test file passes twenty repeat runs.',
  suite: 'The full test suite passes.',
} as const;
export type Verification =
  | { verdict: 'accepted'; failedCheck: null; evidence: string; killed?: string[]; addedTests?: number }
  | { verdict: 'rejected'; failedCheck: FailedCheck; evidence: string; stoppedAt?: 'regression' };

export function mutantStatus(json: string, survivor: Survivor): string | undefined {
  return statusFor(JSON.parse(json) as MutationReport, survivor);
}

function statusFor({ files }: MutationReport, survivor: Survivor): string | undefined {
  const file = Object.entries(files).find(([path]) => path.replaceAll('\\', '/') === survivor.file)?.[1];
  return file?.mutants.find(({ mutatorName, replacement, location: { start, end } }) =>
    mutatorName === survivor.mutatorName && replacement === survivor.replacement &&
    start.line === survivor.line && start.column === survivor.column &&
    end.line === survivor.endLine && end.column === survivor.endColumn)?.status;
}

function shortEvidence(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
}

export function testRequest(cwd: string, testCommand: string, options: string[]) {
  const [command, ...args] = testCommand.trim().split(/\s+/);
  return { command: command || 'npx', args: [...args, ...options], cwd, timeoutMs: testTimeout };
}

function testRunner(runner: Runner, cwd: string, testCommand: string) {
  return (options: string[]) => runner.run(testRequest(cwd, testCommand, options));
}

export function testReport(cwd: string, testFile?: string, suffix = '') {
  // Keep the command argument relative: the encoded attempt path contains %,
  // which the Windows package-command shim deliberately refuses.
  const output = `node_modules/.graveyard-vitest${suffix}.json`;
  const report = join(cwd, output);
  mkdirSync(dirname(report), { recursive: true });
  const clear = () => { rmSync(report, { force: true }); };
  clear();
  return { args: ['--reporter=json', `--outputFile=${output}`, ...(testFile ? [testFile] : [])],
    read: () => readTestReport(report), exists: () => existsSync(report), clear };
}

function readTestReport(report: string) {
  const json = JSON.parse(readFileSync(report, 'utf8')) as {
    testResults: { name?: string; status?: string; message?: string;
      assertionResults: { status: string; fullName: string; ancestorTitles?: string[]; title?: string; failureMessages?: string[] }[] }[];
  };
  const passed: string[] = [];
  const filterNames = new Map<string, Set<string>>();
  const failures: string[] = [];
  const assertionErrors: string[] = [];
  for (const suite of json.testResults) {
    let failed = false;
    for (const { status, fullName, ancestorTitles, title, failureMessages } of suite.assertionResults) {
      if (typeof status !== 'string' || typeof fullName !== 'string') throw new Error('Invalid Vitest JSON assertion result.');
      if (status === 'passed') {
        passed.push(fullName);
        // The JSON reporter joins titles with spaces, but Vitest 5 filters on the
        // hierarchy joined with " > ". Use the original components, not split(fullName).
        const names = filterNames.get(fullName) ?? new Set<string>();
        names.add(ancestorTitles && title !== undefined ? [...ancestorTitles, title].join(' > ') : fullName);
        filterNames.set(fullName, names);
      }
      if (status === 'failed') {
        failed = true;
        const detail = `${fullName}: ${failureMessages?.join('\n') || 'No error details reported.'}`;
        failures.push(detail);
        if (failureMessages?.some((message) => message.startsWith('AssertionError:'))) assertionErrors.push(detail);
      }
    }
    if (!failed && suite.status === 'failed' && suite.message) failures.push(`${suite.name ?? 'Test file'}: ${suite.message}`);
  }
  return { passed, filterNames, failure: failures.join('\n'), failed: failures.length, assertionErrors };
}

export class TestInfrastructureError extends Error {}

async function checkTests(test: ReturnType<typeof testRunner>, cwd: string, testFile?: string, options: string[] = [], suffix = '') {
  const report = testReport(cwd, testFile, suffix);
  try {
    try { await test([...report.args, ...options]); } catch (error) {
      // An interrupted runner may have left a report with some failing assertions.
      const diagnostic = error instanceof Error ? error.message : String(error);
      if (error instanceof TestInfrastructureError || error instanceof CommandTimeout || !report.exists() || /\b(?:ENOSPC|EIO|EMFILE|ENOMEM|EBUSY|EPERM|ETIMEDOUT|SIGTERM|SIGKILL)\b/.test(diagnostic)) throw error;
      const result = report.read();
      if (!result.failure) throw error;
      return result;
    }
    return report.read();
  } finally { report.clear(); }
}

export const timeoutEvidence = ({ minutes }: CommandTimeout) =>
  `The test run did not finish within ${String(minutes)} minutes. Check for an endless loop.`;

/** While checking the Writer's test, running out of time is a failure of that test. */
async function checkWrittenTests(...args: Parameters<typeof checkTests>): Promise<Pick<ReturnType<typeof readTestReport>, 'passed' | 'filterNames' | 'failure'>> {
  try { return await checkTests(...args); }
  catch (error) {
    if (!(error instanceof CommandTimeout)) throw error;
    return { passed: [], filterNames: new Map(), failure: timeoutEvidence(error) };
  }
}

export type RepeatResult = { passed: string[] } | { run: number; failure: string };

export async function repeatTests(runner: Runner, cwd: string, testCommand: string, testFile: string): Promise<RepeatResult> {
  const test = testRunner(runner, cwd, testCommand);
  const batch = randomUUID();
  const concurrency = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
  let next = 1;
  let failure: Extract<RepeatResult, { run: number }> | undefined;
  let infrastructure: { error: unknown } | undefined;
  let passed: string[] = [];
  function recordFailure(run: number, reason: string) {
    if (!failure || run < failure.run) failure = { run, failure: reason };
  }
  async function lane() {
    while (!failure && !infrastructure && next <= 20) {
      const run = next++;
      try {
        const result = await checkWrittenTests(test, cwd, testFile, [], `-${batch}-${String(run)}`);
        if (result.failure) recordFailure(run, result.failure);
        if (run === 20) passed = result.passed;
      } catch (error) {
        infrastructure ??= { error };
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, lane));
  if (infrastructure) throw infrastructure.error;
  return failure ?? { passed };
}

export async function capturePassingTests(runner: Runner, packageDir: string, testCommand: string,
  survivor: Survivor): Promise<string[]> {
  const { passed, failure } = await checkTests(testRunner(runner, packageDir, testCommand), packageDir, testFileFor(survivor.file));
  if (failure) throw new Error(failure);
  return passed;
}

const reject = (failedCheck: FailedCheck, error: unknown): Extract<Verification, { verdict: 'rejected' }> =>
  ({ verdict: 'rejected', failedCheck, evidence: shortEvidence(error) });

export async function changedTestProblem(git: ReturnType<typeof gitRunner>, cwd: string, testFile: string): Promise<string | undefined> {
  const modified = await git(['diff', '--name-only', '--no-renames', '--relative', '-z', 'HEAD', '--', 'src'], cwd, true);
  const untracked = await git(['ls-files', '--others', '-z', '--', 'src'], cwd, true);
  const paths = (modified + untracked).split('\0').filter(Boolean);
  if (paths.length !== 1 || paths[0] !== testFile || modified === '') {
    return `Expected only the tracked test ${testFile}; changed paths: ${JSON.stringify(paths)}.`;
  }
}

export async function verify(runner: Runner, packageDir: string, testCommand: string, survivor: Survivor,
  reportFile: string, baseline: readonly string[], others: readonly Survivor[] = [], requireAll = false, onPassingTests?: (passed: string[]) => void): Promise<Verification> {
  const git = gitRunner(runner);
  const cwd = packageDir;
  const testFile = testFileFor(survivor.file);
  const test = testRunner(runner, cwd, testCommand);
  const unexpected = await changedTestProblem(git, cwd, testFile);
  if (unexpected) return reject('diff', unexpected);
  const patch = await git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=1000000', 'HEAD', '--', testFile], cwd, true);
  const problem = diffProblem(patch) ?? testContentProblem(patch, cwd, testFile);
  if (problem) return reject('diff', problem);

  const { passed, filterNames, failure } = await checkWrittenTests(test, cwd, testFile);
  if (failure) return reject('test', failure);
  const before = new Set(baseline);
  // If the suite contains duplicate names, still require every previous occurrence to pass.
  const counts = new Map<string, number>();
  for (const name of passed) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const name of baseline) {
    const count = counts.get(name) ?? 0;
    if (count === 0) return { ...reject('diff', 'A previously passing test did not run and pass.'), stoppedAt: 'regression' };
    counts.set(name, count - 1);
  }
  const duplicate = requireAll && [...counts].find(([name, count]) => count > (before.has(name) ? 0 : 1));
  if (duplicate) return reject('diff', `Duplicate test title in the same suite: ${duplicate[0]}.`);
  const newTests = [...counts.keys()].filter((name) => !before.has(name));
  if (newTests.length === 0) return { ...reject('diff', 'No new passing test was added.'), stoppedAt: 'regression' };
  // Escape each other UTF-16 unit for a literal name match, including Windows shell-sensitive characters.
  const literal = (name: string) => name.replace(/[^A-Za-z0-9]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const patterns = new Set(newTests.flatMap((name) => [...(filterNames.get(name) ?? [name])]));
  const asserted = new Set<string>();
  for (const names of splitToFit([...patterns].map(literal), maxListLength - '^(?:)$'.length)) {
    const pattern = `^(?:${names.join('|')})$`;
    if (pattern.length > maxListLength) return reject('test', 'The name of a new test is too long to run it on its own.');
    const assertions = await checkWrittenTests(test, cwd, testFile, ['--expect.requireAssertions', `--testNamePattern=${pattern}`]);
    if (assertions.failure) return reject('test', assertions.failure);
    for (const name of assertions.passed) asserted.add(name);
  }
  if (newTests.some((name) => !asserted.has(name))) return reject('test', 'New tests did not run with assertions required.');

  rmSync(reportFile, { force: true });
  const siblings = others.filter(({ file }) => file === survivor.file);
  const ranges = [...new Set([survivor, ...siblings].map(({ file, line, endLine }) => `${file}:${String(line)}-${String(endLine)}`))].join(',');
  const line = String(survivor.line);
  const range = `${survivor.file}:${line}:${String(survivor.column)}-${String(survivor.endLine)}:${String(survivor.endColumn)}`;
  try {
    await runStryker(runner, cwd, ranges.length > maxListLength ? survivor.file : ranges, reportFile);
  } finally {
    await git(['-c', 'core.autocrlf=false', 'restore', '--source=HEAD', '--staged', '--worktree', '--', survivor.file], cwd);
  }
  const mutationReport = JSON.parse(readFileSync(reportFile, 'utf8')) as MutationReport;
  const statuses = [survivor, ...siblings].map((item) => statusFor(mutationReport, item));
  const unavailable = (requireAll ? statuses : statuses.slice(0, 1)).find((status) => status === 'Timeout' || status === 'RuntimeError');
  if (unavailable) throw new Error(`Stryker could not finish a claimed mutation: ${unavailable}.`);
  const [status] = statuses;
  if (status === undefined) {
    if (requireAll) return reject('mutant', `Exact mutant at ${range} was not found.`);
    throw new Error(`Exact mutant at ${range} was not found.`);
  }
  if (status !== 'Killed') return reject('mutant', `Exact mutant at ${range} was ${status}.`);

  const killed = siblings.filter((item) => statusFor(mutationReport, item) === 'Killed').map(survivorKey);
  if (requireAll && killed.length !== others.length) return reject('mutant', 'Not all claimed survivors were Killed.');

  // Match the default UTF-16 code-unit order regardless of locale.
  const compareNames = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const repeat = await (runner.repeatTests ? runner.repeatTests(cwd, testCommand, testFile) : repeatTests(runner, cwd, testCommand, testFile));
  if ('failure' in repeat) return reject('repeat', `Run ${String(repeat.run)}/20 failed:\n${repeat.failure}`);
  if (onPassingTests) {
    // Compare with run 20, not whichever run happened to finish last.
    const originalNames = [...passed].sort(compareNames);
    const names = [...repeat.passed].sort(compareNames);
    if (names.length === passed.length && names.every((name, index) => name === originalNames[index])) onPassingTests(repeat.passed);
  }
  const suite = await checkWrittenTests(test, cwd);
  if (suite.failure) return reject('suite', suite.failure);
  return { verdict: 'accepted', failedCheck: null, addedTests: passed.length - baseline.length, ...(killed.length ? { killed } : {}), evidence: `Exact mutant at ${range} was Killed; test passed on real code and all 20 repeat runs; full suite passed.` };
}
