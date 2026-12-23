import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { acquireLock } from '../scout/lock.js';
import { TestInfrastructureError } from './index.js';
import { runRepeatWorker } from './repeat-worker.js';

const exec = promisify(execFile);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

it('returns assertion evidence but rejects a tool outage even if it wrote the same report', async () => {
  const work = mkdtempSync(join(tmpdir(), 'gs-repeat-result-'));
  const lock = join(work, 'command.sqlite');
  try {
    await expect(runRepeatWorker([lock], work)).rejects.toThrow('Missing repeat worker arguments.');
    writeFileSync(join(work, 'fixture.cjs'), `
const file = process.argv.find(arg => arg.startsWith('--outputFile=')).slice('--outputFile='.length);
require('node:fs').writeFileSync(file, JSON.stringify({ testResults: [{ assertionResults: [
  { status: 'failed', fullName: 'handles an empty list', failureMessages: ['AssertionError: expected 0 to be 1'] }
] }] }));
console.error('fixture diagnostic');
process.exit(Number(process.argv[2]));
`);
    const run = (exit: number) => runRepeatWorker([lock, String(process.pid), `node fixture.cjs ${String(exit)}`, 'test.ts'], work);
    const result = await run(1);
    expect(result).toHaveProperty('run', 1);
    expect(result).toHaveProperty('failure', 'handles an empty list: AssertionError: expected 0 to be 1');
    await expect(run(0)).resolves.toEqual(result);
    await expect(run(2)).rejects.toThrow(TestInfrastructureError);
    expect(readdirSync(join(work, 'node_modules'))).toEqual([]);
    acquireLock(lock)();
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 5 }); }
});

it('only lets a new owner take the command lock after every repeat from the killed owner has stopped', async () => {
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
fs.writeFileSync('started-' + run, String(process.pid));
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
      const pids = [1, 2].map((run) => Number(readFileSync(join(work, `started-${String(run)}`), 'utf8')));
      expect(pids.every(isAlive)).toBe(true);
      owner.kill('SIGKILL');
      await closed;
      const expectNeitherRepeatAlive = () => { expect(pids.map(isAlive)).toEqual([false, false]); };
      if (process.platform === 'win32') {
        // A Windows job can kill the whole batch. If it didn't, the lock must
        // still be busy while those runs are alive; allow them to drain.
        let release: (() => void) | undefined;
        try { release = acquireLock(lock); }
        catch (error) { expect((error as Error).message).toMatch(/locked|busy/i); }
        if (release) {
          try { expectNeitherRepeatAlive(); } finally { release(); }
        } else {
          for (const run of [1, 2]) writeFileSync(join(work, `release-${String(run)}`), '');
        }
        await vi.waitFor(() => { acquireLock(lock)(); }, { timeout: 5000 });
        expectNeitherRepeatAlive();
        expect(existsSync(join(work, 'started-3'))).toBe(false);
        return;
      }
      writeFileSync(join(work, 'release-1'), '');
      await vi.waitFor(() => {
        expect(existsSync(join(work, 'finished-1'))).toBe(true);
        expect(readdirSync(join(work, 'node_modules'))).not.toContainEqual(expect.stringMatching(/-1\.json$/));
      }, { timeout: 5000 });
      expect(() => { acquireLock(lock)(); }).toThrow(/locked|busy/i);
      expect(existsSync(join(work, 'finished-2'))).toBe(false);
      writeFileSync(join(work, 'release-2'), '');
      await vi.waitFor(() => { acquireLock(lock)(); });
      expectNeitherRepeatAlive();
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
