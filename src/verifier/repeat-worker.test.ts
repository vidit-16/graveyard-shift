import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { acquireLock } from '../scout/lock.js';

const exec = promisify(execFile);

it('holds the real command lock after the owner dies until every active repeat has finished', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-repeats-'));
  const work = join(dir, 'work');
  const lock = join(dir, 'scout-command.sqlite');
  mkdirSync(work);
  try {
    const dist = join(dir, 'dist');
    await exec(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist]);
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'junction');
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    // Force two lanes even on a single-core CI machine. Fail run 1 on release so
    // the worker must drain run 2 without dispatching any further repeats.
    writeFileSync(join(dir, 'parallel.cjs'), "require('node:os').availableParallelism = () => 4; require('node:module').syncBuiltinESMExports();");
    writeFileSync(join(work, 'fixture.cjs'), `
const fs = require('node:fs');
const output = process.argv.find(arg => arg.startsWith('--outputFile=')).split('=')[1];
const run = /-(\\d+)\\.json$/.exec(output)[1];
fs.writeFileSync('started-' + run, '');
const deadline = Date.now() + 12000;
const timer = setInterval(() => {
  if (Date.now() > deadline) process.exit(2);
  if (!fs.existsSync('release-' + run)) return;
  clearInterval(timer);
  fs.writeFileSync(output, JSON.stringify({testResults: [{assertionResults: [{status: run === '1' ? 'failed' : 'passed', fullName: 'fixture'}]}]}));
  fs.writeFileSync('finished-' + run, '');
}, 10);
`);
    const runner = pathToFileURL(join(dist, 'scout', 'runner.js')).href;
    const owner = spawn(process.execPath, ['--input-type=module', '-e', `
const { createRunner } = await import(process.argv[1]);
await createRunner(process.argv[2]).repeatTests(process.cwd(), 'node fixture.cjs', 'test.ts');
`, runner, dir], {
      cwd: work, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_OPTIONS: `--require "${join(dir, 'parallel.cjs').replaceAll('\\', '/')}"` },
    });
    let diagnostics = '';
    owner.stderr.setEncoding('utf8').on('data', (chunk: string) => { diagnostics += chunk; });
    const closed = new Promise((resolve) => owner.once('close', resolve));
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(work, 'started-1')), diagnostics).toBe(true);
        expect(existsSync(join(work, 'started-2'))).toBe(true);
      }, { timeout: 5000 });
      owner.kill('SIGKILL');
      await closed;
      writeFileSync(join(work, 'release-1'), '');
      await vi.waitFor(() => {
        expect(existsSync(join(work, 'finished-1'))).toBe(true);
        expect(readdirSync(join(work, 'node_modules'))).not.toContainEqual(expect.stringMatching(/-1\.json$/));
      }, { timeout: 5000 });
      expect(() => { acquireLock(lock)(); }).toThrow(/locked|busy/i);
      expect(existsSync(join(work, 'finished-2'))).toBe(false);
      writeFileSync(join(work, 'release-2'), '');
      await vi.waitFor(() => { acquireLock(lock)(); });
      expect(existsSync(join(work, 'finished-2'))).toBe(true);
      expect(existsSync(join(work, 'started-3'))).toBe(false);
      expect(readdirSync(join(work, 'node_modules'))).toEqual([]);
    } finally {
      owner.kill();
      await closed;
      for (const run of [1, 2]) writeFileSync(join(work, `release-${String(run)}`), '');
      await vi.waitFor(() => { acquireLock(lock)(); }, { timeout: 13000 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}, 35_000);
