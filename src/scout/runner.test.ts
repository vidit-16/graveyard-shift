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

  it('launches the Omega worker with the same lock and no inherited secrets or npm settings', async () => {
    vi.stubEnv('npm_config_cache', 'outside the workspace');
    vi.stubEnv('GH_TOKEN', 'not for Tirion');
    vi.stubEnv('GS_GITHUB_TOKEN', 'not for any worker');
    vi.stubEnv('GS_SONAR_TOKEN', 'also not for any worker');
    vi.stubEnv('USERPROFILE', 'profile root');
    try {
      const filtered = createRunner(stateDir).capture({ ...request, command: 'tirion', tirionRole: 'writer' });
      child.emit('close', 0, null);
      await filtered;
      const [, args, options] = spawn.mock.calls[0] ?? [];
      expect(args?.[0]).toMatch(/tirion-worker\.js$/);
      expect(args?.slice(1, 5)).toEqual([join(stateDir, 'scout-command.sqlite'), String(process.pid), 'writer', 'tirion']);
      expect(options?.env).toMatchObject({ USERPROFILE: 'profile root' });
      expect(options?.env).not.toHaveProperty('GH_TOKEN');
      expect(options?.env).not.toHaveProperty('GS_GITHUB_TOKEN');
      expect(options?.env).not.toHaveProperty('GS_SONAR_TOKEN');
      const command = createRunner(stateDir).run(request);
      child.emit('close', 0, null);
      await command;
      const workerEnv = spawn.mock.calls[1]?.[2].env;
      expect(workerEnv).not.toHaveProperty('GS_GITHUB_TOKEN');
      expect(workerEnv).not.toHaveProperty('GS_SONAR_TOKEN');
      expect(options?.env).not.toHaveProperty('npm_config_cache');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes Unix session variables and only opted-in provider variables to the Tirion worker', async () => {
    const sessionKeys = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
      'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
    const session = Object.fromEntries(sessionKeys.map((key) => [key, `test-${key}`]));
    for (const [key, value] of Object.entries(session)) vi.stubEnv(key, value);
    vi.stubEnv('GS_TIRION_ENV', ' ANTHROPIC_API_KEY, , UNSET_TEST_KEY, ANTHROPIC_API_KEY ');
    vi.stubEnv('ANTHROPIC_API_KEY', 'provider test key');
    vi.stubEnv('UNSET_TEST_KEY', undefined);
    vi.stubEnv('OTHER_API_KEY', 'not selected');
    try {
      const pending = createRunner(stateDir).capture({ ...request, command: 'tirion', tirionRole: 'reviewer' });
      child.emit('close', 0, null);
      await pending;
      const [, args, options] = spawn.mock.calls[0] ?? [];
      expect(args?.slice(5)).toEqual(['ANTHROPIC_API_KEY,UNSET_TEST_KEY', ...request.args]);
      expect(options?.env).toMatchObject({ ...session, ANTHROPIC_API_KEY: 'provider test key' });
      expect(options?.env).not.toHaveProperty('GS_TIRION_ENV');
      expect(options?.env).not.toHaveProperty('OTHER_API_KEY');
      expect(options?.env).not.toHaveProperty('UNSET_TEST_KEY');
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
