import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Command } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { mutantStatus, verify, type FailedCheck } from './index.js';

const survivor: Survivor = {
  file: 'src/add/index.ts', line: 9, column: 5, endLine: 9, endColumn: 7,
  mutatorName: 'ArithmeticOperator', replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived',
};
const testFile = 'src/add/test.ts';
const mutation = { mutatorName: survivor.mutatorName, replacement: survivor.replacement,
  location: { start: { line: survivor.line, column: survivor.column } } };
const report = (status: string) => JSON.stringify({ files: { 'src\\add\\index.ts': { mutants: [
  { ...mutation, status: 'Killed', replacement: '*' },
  { ...mutation, status: 'Killed', mutatorName: 'Other' },
  { ...mutation, status: 'Killed', location: { start: { line: 9, column: 4 } } },
  { ...mutation, status: 'Killed', location: { start: { line: 8, column: 5 } } },
  { ...mutation, status },
] } } });

describe('Verifier', () => {
  let dir: string;
  let reportFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gs-verifier-'));
    reportFile = join(dir, 'mutation.json');
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function runWith(failure?: FailedCheck, mutationError = false) {
    let vitestRuns = 0;
    const run = vi.fn(async ({ command, args, env }: Command) => {
      await Promise.resolve();
      if (command === 'git') {
        if (args[0] === 'diff') return `${testFile}\0`;
        return args[0] === 'ls-files' && failure === 'diff' ? 'src/sneaky.ts\0' : '';
      }
      if (args.includes('stryker')) {
        if (mutationError) throw new Error('Stryker stopped');
        if (!env?.GS_STRYKER_REPORT) throw new Error('Missing report path');
        writeFileSync(env.GS_STRYKER_REPORT, report(failure === 'mutant' ? 'Survived' : 'Killed'));
      } else {
        const isSuite = args.at(-1) !== testFile;
        vitestRuns++;
        if ((failure === 'suite' && isSuite) || (failure === 'repeat' && vitestRuns === 3) || (failure === 'test' && vitestRuns === 1)) {
          throw new Error('Vitest did not pass');
        }
      }
      return '';
    });
    return { run, result: verify({ run }, dir, 'npx vitest run -c config.ts', survivor, reportFile) };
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
    expect(calls[3]).toMatchObject({ command: 'npx', args: ['--no-install', 'stryker', 'run', 'stryker.gs.mjs', '--mutate', 'src/add/index.ts:9-9'], env: { GS_STRYKER_REPORT: reportFile } });
    expect(calls[4]?.args.slice(-2)).toEqual(['--', survivor.file]);
    expect(calls.filter(({ args }) => args.at(-1) === testFile)).toHaveLength(21);
    expect(calls.at(-1)?.args).toEqual(['vitest', 'run', '-c', 'config.ts']);
  });

  it.each([
    ['diff', 'src/sneaky.ts', 2], ['test', 'Vitest did not pass', 3], ['mutant', 'was Survived', 5],
    ['repeat', 'Run 2/20 failed', 7], ['suite', 'Vitest did not pass', 26],
  ] as const)('stops on a failed %s check with short evidence', async (failedCheck, evidence, calls) => {
    const { result, run } = runWith(failedCheck);
    const verification = await result;
    expect(verification).toMatchObject({ verdict: 'rejected', failedCheck });
    expect(verification.evidence).toContain(evidence);
    expect(run).toHaveBeenCalledTimes(calls);
  });

  it('restores the source even if the mutation command fails', async () => {
    const { result, run } = runWith(undefined, true);
    await expect(result).resolves.toEqual({ verdict: 'rejected', failedCheck: 'mutant', evidence: 'Stryker stopped' });
    expect(run.mock.lastCall?.[0].args.slice(-2)).toEqual(['--', survivor.file]);
  });
});
