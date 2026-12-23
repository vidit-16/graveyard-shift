import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandInvocation, runCommand, runWorker } from './command.js';
import { acquireLock, waitForLock } from './lock.js';
import { closed } from './processes.js';
import { loadTarget } from './target.js';

describe('command worker', () => {
  let dir: string;
  let lock: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gs-command-'));
    lock = join(dir, 'worker.sqlite');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('invokes pnpm and npx directly on Unix and through .cmd shims on Windows', () => {
    expect(commandInvocation('pnpm', ['install'], 'linux')).toEqual({ file: 'pnpm', args: ['install'], verbatim: false });
    expect(commandInvocation('npx', ['vitest'], 'darwin')).toEqual({ file: 'npx', args: ['vitest'], verbatim: false });
    const args = ['run', '--mutate', 'src/a/index.ts,src/with space/index.ts'];
    expect(commandInvocation('npx', args, 'win32', 'custom-cmd.exe')).toEqual({
      file: 'custom-cmd.exe', args: ['/d', '/v:off', '/s', '/c', '"npx.cmd "run" "--mutate" "src/a/index.ts,src/with space/index.ts""'], verbatim: true,
    });
    vi.stubEnv('ComSpec', undefined);
    expect(commandInvocation('pnpm', ['install'], 'win32').file).toBe('cmd.exe');
    expect(commandInvocation('git', ['status'], 'win32').file).toBe('git');
    expect(() => commandInvocation('pnpm', ['"unsafe"'], 'win32')).toThrow(/Unsupported character/);
  });

  it.each([
    ['install', '"npx.cmd "--yes" "pnpm@10" "install" "--frozen-lockfile""'],
    ['addStryker', '"npx.cmd "--yes" "pnpm@10" "add" "-D" "-w" "@stryker-mutator/core@10.1.1" "@stryker-mutator/vitest-runner@10.1.1""'],
  ] as const)('preserves versioned package arguments for date-fns %s on Windows', (step, script) => {
    const target = loadTarget(process.cwd(), 'date-fns');
    const [command = '', ...args] = target[step].split(/\s+/);
    expect(commandInvocation(command, args, 'win32', 'cmd.exe')).toEqual({
      file: 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', script], verbatim: true,
    });
  });

  it('runs a real subprocess, returns its status, and releases the guard on exit or spawn failure', async () => {
    const parentPid = String(process.pid);
    await expect(runWorker([lock, parentPid, process.execPath, '-e', 'process.exitCode = 7'])).resolves.toBe(7);
    await expect(runWorker([lock, parentPid, join(dir, 'missing-command')])).rejects.toThrow('ENOENT');
    const release = acquireLock(lock);
    release();
  });

  it.each(['SIGTERM', 'SIGHUP'] as const)('stops the command on %s', async (signal) => {
    const listeners = process.listenerCount(signal);
    const run = runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 60_000, { stdio: 'ignore' }, closed);
    process.emit(signal, signal);
    await expect(run).rejects.toThrow(`interrupted by ${signal}`);
    expect(process.listenerCount(signal)).toBe(listeners);
  });

  it('validates worker inputs', async () => {
    for (const args of [[], [lock], [lock, String(process.pid)]]) {
      await expect(runWorker(args)).rejects.toThrow(/Missing Scout command worker arguments/);
    }
  });

  it('waits for an orphan command guard, but surfaces non-contention SQLite errors', async () => {
    const release = acquireLock(lock);
    const waiting = waitForLock(lock);
    release();
    const acquired = await waiting;
    acquired();
    await expect(waitForLock(join(dir, 'missing', 'worker.sqlite'))).rejects.toThrow(/unable to open/);
  });
});
