import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CommandTimeout, testTimeout } from '../scout/processes.js';
import type { CaptureRunner } from '../scout/runner.js';
import { reproduce } from './reproduction.js';

it('never counts a timeout as a reproduced bug, even after a failed assertion', async () => {
  const runner: CaptureRunner = {
    run: () => Promise.resolve(''),
    capture({ args, cwd, timeoutMs }) {
      const output = args.find((arg) => arg.startsWith('--outputFile='))?.slice('--outputFile='.length) ?? '';
      writeFileSync(join(cwd, output), JSON.stringify({ testResults: [{ assertionResults: [
        { fullName: 'adds', status: 'failed', failureMessages: ['AssertionError: expected 3 to be 4'] }] }] }));
      return Promise.reject(new CommandTimeout('npx', timeoutMs ?? 0));
    },
  };
  const example = "import { expect, it } from 'vitest';\nimport { add } from './index';\nit('adds', () => { expect(add(1, 2)).toBe(4); });";
  const target = { repo: '', packageDir: '.', install: 'setup', addStryker: 'setup', mutate: [], testCommand: 'npx vitest run' };
  const result = await reproduce(runner, () => Promise.resolve(''), process.cwd(), process.cwd(), target, 'src/add/test.ts', example);
  const evidence = 'The test run did not finish within 10 minutes. Check for an endless loop.';
  expect(testTimeout).toBe(600_000);
  expect(result).toMatchObject({ problem: evidence, receipt: { result: 'invalid', exitCode: null, output: evidence } });
});
