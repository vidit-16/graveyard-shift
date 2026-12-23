import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runRepeatWorker } from '../verifier/repeat-worker.js';
import { runWorker } from './command.js';
import { acquireLock } from './lock.js';
import { CommandTimeout } from './processes.js';
import { collect } from './runner.js';

vi.mock('./processes.js', async (load) => ({ ...await load<typeof import('./processes.js')>(), testTimeout: 3000 }));

const exec = promisify(execFile);
const limit = 3000;
// On Windows a detached child outlives its parent unless the whole tree is stopped. On Unix it would leave the group.
const endlessLoop = `
const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
  { stdio: 'ignore', detached: process.platform === 'win32' });
require('node:fs').appendFileSync('pids', process.pid + ' ' + child.pid + ' ');
for (;;) {}
`;

let dir: string;
let lock: string;
let script: string;
const pids = () => readFileSync(join(dir, 'pids'), 'utf8').trim().split(' ').map(Number);
function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}
async function expectAllStopped() {
  expect(pids().length).toBeGreaterThanOrEqual(2);
  await vi.waitFor(() => { expect(pids().filter(isAlive)).toEqual([]); }, { timeout: 5000 });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gs-timeout-'));
  lock = join(dir, 'scout-command.sqlite');
  script = join(dir, 'loop.cjs');
  writeFileSync(script, endlessLoop.replace("'pids'", JSON.stringify(join(dir, 'pids'))));
});
afterEach(async () => {
  if (existsSync(join(dir, 'pids'))) {
    for (const pid of pids().filter(isAlive)) process.kill(pid, 'SIGKILL');
    // Windows does not remove the working directory of a process that is still ending.
    await vi.waitFor(() => { expect(pids().filter(isAlive)).toEqual([]); }, { timeout: 5000 });
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it('stops an endless loop with its child and then frees the lock', async () => {
  const run = runWorker([lock, String(process.pid), process.execPath, script], limit);
  await expect(run).rejects.toThrow(CommandTimeout);
  await expect(run).rejects.toThrow(`${process.execPath} timed out after 0.05 minutes`);
  acquireLock(lock)();
  await expectAllStopped();
});

it('stops endless repeat runs and reports them as a failure of the test', async () => {
  await expect(runRepeatWorker([lock, String(process.pid), 'node loop.cjs', 'test.ts'], dir)).resolves.toEqual({
    run: 1, failure: 'The test run did not finish within 0.05 minutes. Check for an endless loop.',
  });
  acquireLock(lock)();
  await expectAllStopped();
});

it('does not wait for a leftover grandchild that holds the output pipe', async () => {
  const child = spawn(process.execPath, ['-e', `
const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true, cwd: require('node:os').tmpdir() });
require('node:fs').writeFileSync('pids', String(child.pid));
child.unref();
console.log('output so far');
process.exitCode = 3;
`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  await expect(collect(child, true, true)).resolves.toEqual({ stdout: 'output so far\n', stderr: '', code: 3, signal: null });
  expect(pids().map(isAlive)).toEqual([true]);
}, 25_000);

it('tells the owner of a real worker about the timeout, and stops the command if the worker is told to stop', async () => {
  const dist = join(dir, 'dist');
  await exec(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist]);
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'junction');
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
const [, runner, stateDir, script] = process.argv;
const { createRunner } = await import(runner);
await createRunner(stateDir).run({ command: 'node', args: [script], cwd: stateDir, timeoutMs: ${String(limit)} })
  .catch((error) => { console.log(error.constructor.name + ': ' + error.message); });
`, pathToFileURL(join(dist, 'scout', 'runner.js')).href, dir, script]);
  expect(stdout.trim()).toBe('CommandTimeout: node timed out after 0.05 minutes');
  acquireLock(lock)();
  await expectAllStopped();
  // Windows ends a process that is sent a signal at once, without telling it.
  if (process.platform === 'win32') return;
  rmSync(join(dir, 'pids'));
  const work = join(dir, 'work');
  mkdirSync(work);
  const worker = spawn(process.execPath, [join(dist, 'scout', 'command-worker.js'), lock, String(process.pid), 'node', script], { cwd: work, stdio: 'ignore' });
  const ended = new Promise((done) => worker.once('close', done));
  await vi.waitFor(() => { expect(existsSync(join(dir, 'pids'))).toBe(true); }, { timeout: 5000 });
  worker.kill('SIGTERM');
  expect(await ended).toBe(1);
  acquireLock(lock)();
  await expectAllStopped();
}, 60_000);
