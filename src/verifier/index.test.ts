import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '../scout/command.js';
import { closed, CommandTimeout } from '../scout/processes.js';
import type { Command } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { capturePassingTests, mutantStatus, repeatTests, verify, type FailedCheck } from './index.js';

vi.mock('node:os', { spy: true });
vi.mocked(availableParallelism).mockReturnValue(8);

const survivor: Survivor = {
  file: 'src/add/index.ts', line: 9, column: 5, endLine: 9, endColumn: 7,
  mutatorName: 'ArithmeticOperator', replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived',
};
const testFile = 'src/add/test.ts';
const mutation = { mutatorName: survivor.mutatorName, replacement: survivor.replacement,
  location: { start: { line: survivor.line, column: survivor.column }, end: { line: survivor.endLine, column: survivor.endColumn } } };
const added = "@@ -1,0 +2 @@\n+it('new case', fn);\n";
const baseline = ['add existing case'];
function vitestReport(names: string[], skipped: string[] = []) {
  return JSON.stringify({ testResults: [{ assertionResults: [
    ...names.map((fullName) => ({ fullName, status: 'passed' })),
    ...skipped.map((fullName) => ({ fullName, status: 'skipped' })),
  ] }] });
}
const report = (status: string) => JSON.stringify({ files: { 'src\\add\\index.ts': { mutants: [
  { ...mutation, status: 'Killed', replacement: '*' },
  { ...mutation, status: 'Killed', mutatorName: 'Other' },
  { ...mutation, status: 'Killed', location: { ...mutation.location, start: { line: 9, column: 4 } } },
  { ...mutation, status: 'Killed', location: { ...mutation.location, start: { line: 8, column: 5 } } },
  { ...mutation, status: 'Killed', location: { ...mutation.location, end: { line: 9, column: 8 } } },
  { ...mutation, status },
] } } });

const exec = promisify(execFile);
const vitest = resolve('node_modules/vitest/vitest.mjs');

it.each([
  ['passes a real assertion', 'expect(add(50, 1)).toBe(51);', 'mutant', 'was Survived'],
  ['rejects an assertion-free test', 'add(50, 1);', 'test', 'expected any number of assertion'],
] as const)('%s in a nested Vitest suite with special characters', async (_name, body, failedCheck, evidence) => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-verifier-vitest-'));
  try {
    const config = 'vitest.stryker.config.mjs';
    const reportFile = join(dir, 'mutation.json');
    const before = ["import { add } from './index';", "describe('outer suite [50%]', () => {",
      "  describe('inner > suite (é)', () => {", "    it('existing smoke test', () => { add(1, 1); });"];
    const addedLine = `    it('adds "one" to $50 [a-z].*? and \\'two\\'', () => { ${body} });`;
    const after = ['  });', '});'];
    mkdirSync(dirname(join(dir, testFile)), { recursive: true });
    writeFileSync(join(dir, survivor.file), 'export const add = (a: number, b: number) => a + b;\n');
    writeFileSync(join(dir, testFile), [...before, addedLine, ...after, ''].join('\n'));
    writeFileSync(join(dir, config), "export default { envDir: false, test: { globals: true, include: ['**/test.ts'] } };\n");
    const run = vi.fn(async ({ command, args, cwd }: Command) => {
      if (command === 'git') {
        if (args.includes('--name-only')) return `${testFile}\0`;
        if (args[0] === 'diff') return ['@@ -1,6 +1,7 @@', ...before.map((line) => ` ${line}`),
          `+${addedLine}`, ...after.map((line) => ` ${line}`), ''].join('\n');
        return '';
      }
      if (args.includes('stryker')) {
        // Stop at the mutation check: both Vitest runs above it are real.
        writeFileSync(reportFile, report('Survived'));
        return '';
      }
      return (await exec(process.execPath, [vitest, ...args.slice(1)], { cwd })).stdout;
    });
    const result = await verify({ run }, dir, `npx vitest run -c ${config}`, survivor, reportFile,
      ['outer suite [50%] inner > suite (é) existing smoke test']);
    expect(result).toMatchObject({ verdict: 'rejected', failedCheck });
    expect(result.evidence).toContain(evidence);
    expect(run.mock.calls.filter(([{ args }]) => args[0] === 'vitest')).toHaveLength(2);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}, 30_000);

describe('Verifier', () => {
  let dir: string;
  let reportFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gs-verifier-'));
    reportFile = join(dir, 'mutation.json');
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function runWith(failure?: FailedCheck, { mutationError = false, patch = added,
    survivorUnderTest = survivor, reportJson = report(failure === 'mutant' ? 'Survived' : 'Killed'),
    results = vitestReport([...baseline, 'add new case']), repeatResults = results, testError = 'JSON report written to disk',
    onPassingTests }: { mutationError?: boolean; patch?: string; survivorUnderTest?: Survivor; reportJson?: string;
      results?: string; repeatResults?: string; testError?: string; onPassingTests?: (names: string[]) => void } = {}) {
    let vitestRuns = 0;
    const run = vi.fn(async ({ command, args, env }: Command) => {
      await Promise.resolve();
      if (command === 'git') {
        if (args.includes('--name-only')) return `${testFile}\0`;
        if (args[0] === 'diff') return patch;
        return args[0] === 'ls-files' && failure === 'diff' ? 'src/sneaky.ts\0' : '';
      }
      if (args.includes('stryker')) {
        if (mutationError) throw new Error('Stryker stopped');
        if (!env?.GS_STRYKER_REPORT) throw new Error('Missing report path');
        writeFileSync(env.GS_STRYKER_REPORT, reportJson);
      } else {
        const isSuite = !args.includes(testFile);
        vitestRuns++;
        const output = args.find((arg) => arg.startsWith('--outputFile='));
        if (!output) throw new Error('Missing output path');
        const path = join(dir, output.slice('--outputFile='.length));
        if ((failure === 'suite' && isSuite) || (failure === 'repeat' && vitestRuns === 4) || (failure === 'test' && vitestRuns === 1)) {
          writeFileSync(path, JSON.stringify({ testResults: [{ assertionResults: [
            { fullName: 'add new case', status: 'failed', failureMessages: ['Expected 1, received 2'] },
          ] }] }));
          throw new Error(testError);
        }
        writeFileSync(path, vitestRuns === 1 ? results : repeatResults);
      }
      return '';
    });
    return { run, result: verify({ run }, dir, 'npx vitest run -c config.ts', survivorUnderTest, reportFile, baseline, [], false, onPassingTests) };
  }

  it('matches the exact mutant and not another kill on that line', () => {
    expect(mutantStatus(report('Survived'), survivor)).toBe('Survived');
    expect(mutantStatus(report('Killed'), { ...survivor, column: 19 })).toBeUndefined();
    expect(mutantStatus(report('Killed'), { ...survivor, file: 'src/b/index.ts' })).toBeUndefined();
  });

  it('verifies against the real code, restores the source after mutation, then repeats 20 times and runs the suite', async () => {
    const { result, run } = runWith();
    const verification = await result;
    expect(verification).toMatchObject({ verdict: 'accepted', failedCheck: null });
    expect(verification.evidence).toContain('Killed');
    const calls = run.mock.calls.map(([request]) => request);
    expect(calls[5]).toMatchObject({ command: 'npx', args: ['--no-install', 'stryker', 'run', 'stryker.gs.mjs', '--mutate', 'src/add/index.ts:9-9'], env: { GS_STRYKER_REPORT: reportFile } });
    expect(calls[6]?.args.slice(-2)).toEqual(['--', survivor.file]);
    expect(calls[4]?.args).toContain('--expect.requireAssertions');
    expect(calls.filter(({ args }) => args[0] === 'vitest' && args.at(-1) === testFile)).toHaveLength(21);
    expect(calls.at(-1)?.args).toEqual(['vitest', 'run', '-c', 'config.ts', '--reporter=json', '--outputFile=node_modules/.graveyard-vitest.json']);
  });

  it('recognizes the same passing names in a different discovery order without locale collation', async () => {
    const collate = vi.spyOn(String.prototype, 'localeCompare').mockReturnValue(0);
    const names = [...baseline, 'Zebra', 'äpfel', 'Apple'];
    const reversed = [...names].reverse();
    const onPassingTests = vi.fn<(names: string[]) => void>();
    try {
      await runWith(undefined, { results: vitestReport(names), repeatResults: vitestReport(reversed), onPassingTests }).result;
      const usedLocale = collate.mock.calls.length;
      expect(usedLocale).toBe(0);
      expect(onPassingTests).toHaveBeenCalledExactlyOnceWith(reversed);
    } finally { collate.mockRestore(); }
  });

  it.each([
    ['diff', 'src/sneaky.ts', 2], ['test', 'add new case: Expected 1, received 2', 4], ['mutant', 'was Survived', 7],
    ['repeat', 'Run 2/20 failed:\nadd new case: Expected 1, received 2', 12], ['suite', 'add new case: Expected 1, received 2', 28],
  ] as const)('stops on a failed %s check with short evidence', async (failedCheck, evidence, calls) => {
    const { result, run } = runWith(failedCheck);
    const verification = await result;
    expect(verification).toMatchObject({ verdict: 'rejected', failedCheck });
    expect(verification.evidence).toContain(evidence);
    expect(run).toHaveBeenCalledTimes(calls);
  });

  it.each(['ETIMEDOUT', 'SIGTERM', 'ENOSPC', 'EBUSY', 'EPERM'])('treats %s as infrastructure even with a failed assertion in the report', async (code) => {
    const { result, run } = runWith('test', { testError: `${'diagnostic '.repeat(200)}${code}` });
    await expect(result).rejects.toThrow(code);
    expect(run.mock.calls.some(([request]) => request.args.includes('stryker'))).toBe(false);
  });

  it('uses distinct reports, stops launching on failure, and drains lower-numbered repeats', async () => {
    const paths = new Set<string>();
    const active: (() => void)[] = [];
    const run = vi.fn(async ({ args }: Command) => {
      const path = args.find((arg) => arg.startsWith('--outputFile='))?.split('=')[1];
      if (!path) throw new Error('Missing report path');
      paths.add(path);
      const number = paths.size;
      await new Promise<void>((resolve) => active.push(resolve));
      writeFileSync(join(dir, path), number <= 2 ? JSON.stringify({ testResults: [{ assertionResults: [
        { status: 'failed', fullName: `repeat ${String(number)}` },
      ] }] }) : vitestReport(baseline));
      return '';
    });
    const complete = vi.fn();
    const result = repeatTests({ run }, dir, 'npx vitest run', testFile).then((value) => { complete(); return value; });
    expect(active).toHaveLength(4);
    expect(paths.size).toBe(4);
    active[1]?.();
    await new Promise((resolve) => setImmediate(resolve));
    for (const finish of active.slice(2)) finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(run).toHaveBeenCalledTimes(4);
    expect(complete).not.toHaveBeenCalled();
    active[0]?.();
    await expect(result).resolves.toMatchObject({ run: 1, failure: 'repeat 1: No error details reported.' });
    expect(readdirSync(join(dir, 'node_modules'))).toEqual([]);
  });

  it('cleans every started repeat report after an infrastructure failure', async () => {
    const { result } = runWith('repeat', { testError: 'ENOSPC' });
    await expect(result).rejects.toThrow('ENOSPC');
    expect(readdirSync(join(dir, 'node_modules'))).toEqual([]);
  });

  it('does not mistake a different end position for the target', () => {
    expect(mutantStatus(report('Killed'), { ...survivor, endColumn: 20 })).toBeUndefined();
  });

  it('passes the entire mutation range to Stryker', async () => {
    const { result, run } = runWith(undefined, { survivorUnderTest: { ...survivor, endLine: 11 } });
    await expect(result).rejects.toThrow('not found');
    expect(run.mock.calls.some(([request]) => request.args.includes('src/add/index.ts:9-11'))).toBe(true);
  });

  it('does not accept deletion of a previous test', async () => {
    const { result } = runWith(undefined, { patch: "@@ -1 +1 @@\n-it('before', fn);\n+it('after', fn);\n" });
    await expect(result).resolves.toMatchObject({ failedCheck: 'diff' });
  });

  it('allows an import to gain names but not to change an alias or module', async () => {
    const patch = "@@ -1 +1 @@\n-import { add as sum } from './index';\n+import { add as sum, sub } from './index';\n" + added;
    await expect(runWith(undefined, { patch }).result).resolves.toMatchObject({ verdict: 'accepted' });
    for (const invalid of [patch.replace('as sum,', 'as total,'), patch.replace("sub } from './index'", "sub } from './other'")]) {
      await expect(runWith(undefined, { patch: invalid }).result).resolves.toMatchObject({ failedCheck: 'diff' });
    }
  });

  it.each([
    'it.only("exclusive", fn)', 'it.skip("skipped", fn)', 'it.todo("todo")', 'it.fails("expected failure", fn)',
    'vi.mock("./index")', '// eslint-disable-next-line', '// @ts-expect-error', '// c8 ignore next',
    '/* istanbul ignore next */', '// v8 ignore next', '// Stryker disable all',
    '/*\n+ eslint-disable\n+*/', '/* node:coverage ignore next */',
  ])('rejects the added line %s', async (line) => {
    await expect(runWith(undefined, { patch: added + `+${line}\n` }).result).resolves.toMatchObject({ failedCheck: 'diff' });
  });

  it.each([
    vitestReport(baseline), vitestReport(['add new case']), vitestReport(['add new case'], baseline),
    vitestReport([...baseline, ...baseline]),
  ])('requires all previous passing names and at least one genuinely new passing name', async (results) => {
    const { result, run } = runWith(undefined, { results });
    await expect(result).resolves.toMatchObject({ failedCheck: 'diff' });
    expect(run.mock.calls.some(([request]) => request.args.includes('stryker'))).toBe(false);
  });

  it.each(['Timeout', 'RuntimeError'])('leaves the survivor retryable when Stryker reports %s for it', async (status) => {
    const { result, run } = runWith(undefined, { reportJson: report(status) });
    await expect(result).rejects.toThrow(`Stryker could not finish a claimed mutation: ${status}`);
    expect(run.mock.lastCall?.[0].args.slice(-2)).toEqual(['--', survivor.file]);
  });

  // Like a real runner, but any Vitest or Stryker run can be replaced with an endless loop.
  function runNames(names: string[], { hangs = () => false, missing }: { hangs?: (args: readonly string[], run: number) => boolean; missing?: string } = {}) {
    let runs = 0;
    return vi.fn(async ({ command, args, cwd, env }: Command) => {
      if (command === 'git') return args.includes('--name-only') ? `${testFile}\0` : args[0] === 'diff' ? added : '';
      const pattern = args.find((arg) => arg.startsWith('--testNamePattern='))?.slice('--testNamePattern='.length);
      const output = args.find((arg) => arg.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (output) {
        runs++;
        writeFileSync(join(cwd, output), vitestReport(pattern ? names.filter((name) => name !== missing && new RegExp(pattern).test(name)) : names));
      } else writeFileSync(env?.GS_STRYKER_REPORT ?? '', report('Killed'));
      if (hangs(args, runs)) await runCommand(process.execPath, ['-e', 'for (;;) {}'], 600, { stdio: 'ignore' }, closed);
      return '';
    });
  }
  const check = (run: ReturnType<typeof runNames>, others: Survivor[] = []) =>
    verify({ run }, dir, 'npx vitest run', survivor, reportFile, baseline, others);

  it.each([
    ['test file', 'test', (_args, run) => run === 1],
    ['assertions', 'test', (args) => args.includes('--expect.requireAssertions')],
    ['repeat', 'repeat', (_args, run) => run === 5],
    ['full suite', 'suite', (args) => args.includes('--reporter=json') && !args.includes(testFile)],
  ] as [string, FailedCheck, (args: readonly string[], run: number) => boolean][])('rejects a test when the %s run times out', async (_name, failedCheck, hangs) => {
    const verification = await check(runNames([...baseline, 'add new case'], { hangs }));
    expect(verification).toMatchObject({ verdict: 'rejected', failedCheck });
    expect(verification.evidence).toContain('The test run did not finish within 0.01 minutes. Check for an endless loop.');
  });

  it('leaves a timeout of the baseline or of Stryker as an infrastructure failure', async () => {
    await expect(capturePassingTests({ run: runNames(baseline, { hangs: () => true }) }, dir, 'npx vitest run', survivor)).rejects.toThrow(CommandTimeout);
    await expect(check(runNames([...baseline, 'add new case'], { hangs: (args) => args.includes('stryker') }))).rejects.toThrow(CommandTimeout);
  });

  it('splits long test names over several runs and requires every one of them', async () => {
    const names = ['a', 'b', 'c'].map((name) => `adds 1 ${name} ${'é'.repeat(600)}`);
    const run = runNames([...baseline, ...names]);
    await expect(check(run)).resolves.toMatchObject({ verdict: 'accepted' });
    const patterns = run.mock.calls.flatMap(([{ args }]) => args.filter((arg) => arg.startsWith('--testNamePattern=')));
    expect(patterns).toHaveLength(3);
    for (const pattern of patterns) expect(pattern.length).toBeLessThan(6100);
    expect(patterns[0]).toContain('^(?:adds\\u00201\\u0020a\\u0020\\u00e9');
    for (const missing of names) {
      await expect(check(runNames([...baseline, ...names], { missing }))).resolves.toMatchObject({ verdict: 'rejected', failedCheck: 'test' });
    }
    await expect(check(runNames([...baseline, 'é'.repeat(1000)]))).resolves.toMatchObject({ verdict: 'rejected', failedCheck: 'test' });
  });

  it.each([[100, false], [300, true]])('with %i other survivors in the file, mutates the whole file: %s', async (count, whole) => {
    const others = Array.from({ length: count }, (_, index) => ({ ...survivor, line: 1000 + index, endLine: 1000 + index }));
    const run = runNames([...baseline, 'add new case']);
    await expect(check(run, others)).resolves.toMatchObject({ verdict: 'accepted' });
    const mutate = run.mock.calls.find(([{ args }]) => args.includes('stryker'))?.[0].args.at(-1);
    expect(mutate).toBe(whole ? survivor.file : [survivor, ...others].map(({ file, line }) => `${file}:${String(line)}-${String(line)}`).join(','));
  });

  it('restores the source even if the mutation command fails', async () => {
    const { result, run } = runWith(undefined, { mutationError: true });
    await expect(result).rejects.toThrow('Stryker stopped');
    expect(run.mock.lastCall?.[0].args.slice(-2)).toEqual(['--', survivor.file]);
  });
});
