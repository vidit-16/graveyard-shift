import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunner } from './runner.js';

type SpawnOptions = { cwd: string; env: NodeJS.ProcessEnv };
const spawn = vi.hoisted(() => vi.fn<(file: string, args: string[], options: SpawnOptions) => unknown>());
vi.mock('node:child_process', () => ({ spawn }));

describe('runner', () => {
  const stateDir = join(process.cwd(), '.graveyard');
  const request = { command: 'git', cwd: process.cwd(), args: ['rev-parse', 'HEAD'] };
  let child: EventEmitter & { stdout: PassThrough; stderr: PassThrough };
  beforeEach(() => {
    child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    spawn.mockReset().mockReturnValue(child);
  });

  it('runs commands through the worker with the supplied working directory and environment', async () => {
    const pending = createRunner(stateDir).run({ ...request, env: { GS_STRYKER_REPORT: 'path to report' } });
    child.stdout.write('stdout\n');
    child.emit('close', 0, null);
    await expect(pending).resolves.toBe('stdout\n');
    expect(spawn).toHaveBeenCalledTimes(1);
    const [file, args, options] = spawn.mock.calls[0] ?? [];
    expect(file).toBe(process.execPath);
    expect(args?.[0]).toMatch(/command-worker\.js$/);
    expect(args?.slice(1)).toEqual([join(stateDir, 'scout-command.sqlite'), String(process.pid), 'git', ...request.args]);
    expect(options?.cwd).toBe(request.cwd);
    expect(options?.env.GS_STRYKER_REPORT).toBe('path to report');
  });

  it('does not clip Git path listings when full stdout is requested', async () => {
    const pending = createRunner(stateDir).run({ ...request, fullStdout: true });
    const listing = 'src/path with spaces.ts\0'.repeat(3000);
    child.stdout.write(listing);
    child.emit('close', 0, null);
    await expect(pending).resolves.toBe(listing);
  });

  it('reports signal exits with stderr and failing status exits with stdout if necessary', async () => {
    const interrupted = createRunner(stateDir).run(request);
    child.stderr.write('child interrupted\n');
    child.emit('close', null, 'SIGTERM');
    await expect(interrupted).rejects.toThrow('git exited with SIGTERM: child interrupted');
    child.stderr = new PassThrough();
    const failed = createRunner(stateDir).run(request);
    child.stdout.write('reported on stdout\n');
    child.emit('close', 1, null);
    await expect(failed).rejects.toThrow('git exited with 1: reported on stdout');
  });

  it('captures both full streams regardless of exit status', async () => {
    const pending = createRunner(stateDir).capture(request);
    const stdout = 'x'.repeat(70000);
    const stderr = 'y'.repeat(70000);
    child.stdout.write(stdout);
    child.stderr.write(stderr);
    child.emit('close', 143, null);
    await expect(pending).resolves.toEqual({ stdout, stderr, code: 143, signal: null });
  });

  it('filters every case variant of the requested prefix only for that child', async () => {
    vi.stubEnv('npm_config_cache', 'outside the workspace');
    vi.stubEnv('NPM_LIFECYCLE_EVENT', 'hunt');
    vi.stubEnv('GS_KEEP', 'unrelated');
    try {
      const runner = createRunner(stateDir);
      const filtered = runner.capture({ ...request, omitEnvPrefix: 'npm_', env: { NpM_CONFIG_USERCONFIG: 'also omit' } });
      child.emit('close', 0, null);
      await filtered;
      const regular = runner.run(request);
      child.emit('close', 0, null);
      await regular;
      const filteredEnv = spawn.mock.calls[0]?.[2].env ?? {};
      expect(Object.keys(filteredEnv).filter((key) => /^npm_/i.test(key))).toEqual([]);
      expect(filteredEnv.GS_KEEP).toBe('unrelated');
      const regularEnv = Object.fromEntries(Object.entries(spawn.mock.calls[1]?.[2].env ?? {})
        .map(([key, value]) => [key.toLowerCase(), value]));
      expect(regularEnv.npm_config_cache).toBe('outside the workspace');
      expect(regularEnv.npm_lifecycle_event).toBe('hunt');
      expect(process.env.npm_config_cache).toBe('outside the workspace');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('propagates launch failures', async () => {
    const pending = createRunner(stateDir).run(request);
    child.emit('error', new Error('ENOENT'));
    await expect(pending).rejects.toThrow('ENOENT');
  });
});
