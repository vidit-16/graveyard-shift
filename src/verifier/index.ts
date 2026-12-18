import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Runner } from '../scout/runner.js';
import { gitRunner, strykerConfig } from '../scout/setup.js';
import { survivorKey, type MutationReport, type Survivor } from '../scout/survivors.js';
import { testFileFor } from '../writer/index.js';
import { diffProblem } from './diff.js';

export type FailedCheck = 'diff' | 'test' | 'mutant' | 'repeat' | 'suite';
export const verifierChecks = {
  baseline: 'Capture the passing tests before the Writer edits.',
  diff: 'Only allowed additions to the tracked sibling test file.',
  test: 'The test file passes on the current code.',
  regression: 'Every previously passing test still passes and at least one new test passes.',
  mutant: 'The exact survivor is killed.',
  repeat: 'The test file passes twenty repeat runs.',
  suite: 'The full test suite passes.',
} as const;
export type Verification =
  | { verdict: 'accepted'; failedCheck: null; evidence: string; killed?: string[] }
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
  return text.length > 2000 ? `…${text.slice(-2000)}` : text;
}

function testRunner(runner: Runner, cwd: string, testCommand: string) {
  const [command, ...args] = testCommand.trim().split(/\s+/);
  return (options: string[]) => runner.run({ command: command || 'npx', args: [...args, ...options], cwd });
}

function testReport(cwd: string, testFile: string) {
  // Keep the command argument relative: the encoded attempt path contains %,
  // which the Windows package-command shim deliberately refuses.
  const output = 'node_modules/.graveyard-vitest.json';
  const report = join(cwd, output);
  mkdirSync(dirname(report), { recursive: true });
  const clear = () => { rmSync(report, { force: true }); };
  clear();
  return { args: ['--reporter=json', `--outputFile=${output}`, testFile], read: () => passingTests(report), clear };
}

function passingTests(report: string): string[] {
  const json = JSON.parse(readFileSync(report, 'utf8')) as {
    testResults: { assertionResults: { status: string; fullName: string }[] }[];
  };
  return json.testResults.flatMap(({ assertionResults }) => assertionResults.flatMap(({ status, fullName }) => {
    if (typeof status !== 'string' || typeof fullName !== 'string') throw new Error('Invalid Vitest JSON assertion result.');
    return status === 'passed' ? [fullName] : [];
  }));
}

export async function capturePassingTests(runner: Runner, packageDir: string, testCommand: string,
  survivor: Survivor): Promise<string[]> {
  const report = testReport(packageDir, testFileFor(survivor.file));
  try {
    await testRunner(runner, packageDir, testCommand)(report.args);
    return report.read();
  } finally {
    report.clear();
  }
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
  reportFile: string, baseline: readonly string[], others: readonly Survivor[] = [], requireAll = false): Promise<Verification> {
  const git = gitRunner(runner);
  const cwd = packageDir;
  const testFile = testFileFor(survivor.file);
  const test = testRunner(runner, cwd, testCommand);
  const unexpected = await changedTestProblem(git, cwd, testFile);
  if (unexpected) return reject('diff', unexpected);
  const patch = await git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', 'HEAD', '--', testFile], cwd, true);
  const problem = diffProblem(patch);
  if (problem) return reject('diff', problem);

  const report = testReport(cwd, testFile);
  let passed: string[];
  try {
    try { await test(report.args); } catch (error) { return reject('test', error); }
    passed = report.read();
  } finally {
    report.clear();
  }
  const before = new Set(baseline);
  // If the suite contains duplicate names, still require every previous occurrence to pass.
  const counts = new Map<string, number>();
  for (const name of passed) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const name of baseline) {
    const count = counts.get(name) ?? 0;
    if (count === 0) return { ...reject('diff', 'A previously passing test did not run and pass.'), stoppedAt: 'regression' };
    counts.set(name, count - 1);
  }
  if (![...counts.keys()].some((name) => !before.has(name))) return { ...reject('diff', 'No new passing test was added.'), stoppedAt: 'regression' };

  rmSync(reportFile, { force: true });
  rmSync(join(cwd, 'node_modules', '.stryker-tmp'), { recursive: true, force: true });
  const siblings = others.filter(({ file }) => file === survivor.file);
  const ranges = [...new Set([survivor, ...siblings].map(({ file, line, endLine }) => `${file}:${String(line)}-${String(endLine)}`))];
  const line = String(survivor.line);
  const range = `${survivor.file}:${line}:${String(survivor.column)}-${String(survivor.endLine)}:${String(survivor.endColumn)}`;
  try {
    await runner.run({ command: 'npx', args: ['--no-install', 'stryker', 'run', strykerConfig,
      '--mutate', ranges.join(',')], cwd, env: { GS_STRYKER_REPORT: reportFile } });
  } finally {
    await git(['-c', 'core.autocrlf=false', 'restore', '--source=HEAD', '--staged', '--worktree', '--', survivor.file], cwd);
  }
  const mutationReport = JSON.parse(readFileSync(reportFile, 'utf8')) as MutationReport;
  const status = statusFor(mutationReport, survivor);
  if (status === undefined) {
    if (requireAll) return reject('mutant', `Exact mutant at ${range} was not found.`);
    throw new Error(`Exact mutant at ${range} was not found.`);
  }
  if (status !== 'Killed') return reject('mutant', `Exact mutant at ${range} was ${status}.`);

  const killed = siblings.filter((item) => statusFor(mutationReport, item) === 'Killed').map(survivorKey);
  if (requireAll && killed.length !== others.length) return reject('mutant', 'Not all claimed survivors were Killed.');

  for (let run = 1; run <= 20; run++) {
    try { await test([testFile]); } catch (error) {
      return reject('repeat', `Run ${String(run)}/20 failed:\n${shortEvidence(error)}`);
    }
  }
  try { await test([]); } catch (error) { return reject('suite', error); }
  return { verdict: 'accepted', failedCheck: null, ...(killed.length ? { killed } : {}), evidence: `Exact mutant at ${range} was Killed; test passed on real code and all 20 repeat runs; full suite passed.` };
}
