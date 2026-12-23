import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { githubAccess, type Fetch } from '../shipper/remote.js';
import { loadShipSettings } from '../shipper/settings.js';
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

  it('starts command, repeat and Tirion workers hidden and attached on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (!platform) throw new Error('Missing process platform descriptor');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const runner = createRunner(stateDir);
      const command = runner.run(request);
      child.emit('close', 0, null);
      await command;
      const tirion = runner.capture({ ...request, tirionRole: 'writer' });
      child.emit('close', 0, null);
      await tirion;
      if (!runner.repeatTests) throw new Error('Missing repeat worker launcher');
      const repeats = runner.repeatTests(request.cwd, 'vitest run', 'test.ts');
      child.stdout.write('{}');
      child.emit('close', 0, null);
      await repeats;
      expect(spawn.mock.calls.map(([, args, options]) => [args[0], options])).toEqual([
        [expect.stringMatching(/[/\\]command-worker\.js$/), expect.objectContaining({ detached: false, windowsHide: true })],
        [expect.stringMatching(/[/\\]tirion-worker\.js$/), expect.objectContaining({ detached: false, windowsHide: true })],
        [expect.stringMatching(/[/\\]repeat-worker\.js$/), expect.objectContaining({ detached: false, windowsHide: true })],
      ]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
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

  it('preserves Omega cancellation separately from the reported exit code and streams', async () => {
    const pending = createRunner(stateDir).capture({ ...request, tirionRole: 'writer' });
    child.emit('message', 'tirion-cut-off');
    child.emit('close', 1, null);
    await expect(pending).resolves.toEqual({ stdout: '', stderr: '', code: 1, signal: null, cutOff: true });
  });

  it.each(['writer', 'reviewer', 'health', 'reporter'] as const)('launches the %s worker with the same lock and no inherited secrets or npm settings', async (role) => {
    vi.stubEnv('npm_config_cache', 'outside the workspace');
    vi.stubEnv('GH_TOKEN', 'not for Tirion');
    vi.stubEnv('FIXTURE_API_KEY', 'not allowlisted');
    vi.stubEnv('GS_TIRION_ENV', undefined);
    vi.stubEnv('GS_GITHUB_TOKEN', 'not for any worker');
    vi.stubEnv('GS_SONAR_TOKEN', 'also not for any worker');
    vi.stubEnv('GS_DISCORD_WEBHOOK', 'not for any worker either');
    vi.stubEnv('USERPROFILE', 'profile root');
    try {
      const filtered = createRunner(stateDir).capture({ ...request, command: 'tirion', tirionRole: role,
        env: { REQUEST_SECRET: 'not allowlisted either' } });
      child.emit('close', 0, null);
      await filtered;
      const [, args, options] = spawn.mock.calls[0] ?? [];
      expect(args?.[0]).toMatch(/tirion-worker\.js$/);
      expect(args?.slice(1, 5)).toEqual([join(stateDir, 'scout-command.sqlite'), String(process.pid), role, 'tirion']);
      expect(options?.env).toMatchObject({ USERPROFILE: 'profile root' });
      expect(options?.env).not.toHaveProperty('GH_TOKEN');
      expect(options?.env).not.toHaveProperty('FIXTURE_API_KEY');
      expect(options?.env).not.toHaveProperty('REQUEST_SECRET');
      expect(options?.env).not.toHaveProperty('GS_GITHUB_TOKEN');
      expect(options?.env).not.toHaveProperty('GS_SONAR_TOKEN');
      expect(options?.env).not.toHaveProperty('GS_DISCORD_WEBHOOK');
      const command = createRunner(stateDir).run({ ...request, env: { gs_discord_webhook: 'not via overrides either' } });
      child.emit('close', 0, null);
      await command;
      const workerEnv = spawn.mock.calls[1]?.[2].env;
      expect(workerEnv).not.toHaveProperty('GS_GITHUB_TOKEN');
      expect(workerEnv).not.toHaveProperty('GS_SONAR_TOKEN');
      expect(workerEnv).not.toHaveProperty('GS_DISCORD_WEBHOOK');
      expect(workerEnv).not.toHaveProperty('gs_discord_webhook');
      expect(options?.env).not.toHaveProperty('npm_config_cache');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('loads shipping tokens from a temporary settings file without leaking them to workers', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gs-ship-settings-'));
    const vars = { GS_SHIP: 'github', GS_SHIP_REPO: 'alice/project', GS_SONAR_PROJECT: 'test',
      GS_GITHUB_TOKEN: 'file-github-secret', GS_SONAR_TOKEN: 'file-sonar-secret' };
    for (const key of [...Object.keys(vars), 'GS_TIRION_ENV']) vi.stubEnv(key, undefined);
    try {
      writeFileSync(join(tmp, 'settings.fixture'), Object.entries(vars).map(([name, value]) => `${name}=${value}`).join('\n'));
      const settings = loadShipSettings('settings.fixture', tmp);
      if (settings.mode !== 'github') throw new Error('Expected file-based settings.');
      expect(settings).toMatchObject({ token: vars.GS_GITHUB_TOKEN, sonarToken: vars.GS_SONAR_TOKEN });
      const fetcher: Fetch = (url) => Promise.resolve(Response.json(url instanceof URL && url.pathname === '/user' ? { login: 'alice' }
        : { full_name: 'alice/project', fork: true, parent: { full_name: 'upstream/project' }, default_branch: 'main', owner: { login: 'alice' } }));
      const runner = createRunner(tmp);
      const remote = (await githubAccess(settings, 'https://github.com/alice/project.git', fetcher))(tmp, runner);
      const push = remote.push('test', 'a'.repeat(40));
      child.emit('close', 0, null);
      await push;
      const plain = runner.run({ ...request, cwd: tmp });
      child.emit('close', 0, null);
      await plain;
      const tirion = runner.capture({ ...request, cwd: tmp, command: 'tirion', tirionRole: 'reviewer' });
      child.emit('close', 0, null);
      await tirion;
      const encoded = Buffer.from(`x-access-token:${vars.GS_GITHUB_TOKEN}`).toString('base64');
      expect(spawn.mock.calls[0]?.[2].env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${encoded}`);
      expect(JSON.stringify(spawn.mock.calls.slice(1))).not.toContain(encoded);
      expect(JSON.stringify(spawn.mock.calls)).not.toContain(vars.GS_GITHUB_TOKEN);
      expect(JSON.stringify(spawn.mock.calls)).not.toContain(vars.GS_SONAR_TOKEN);
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes Unix session variables and only opted-in provider variables to the Tirion worker', async () => {
    const sessionKeys = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
      'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
    const session = Object.fromEntries(sessionKeys.map((key) => [key, `test-${key}`]));
    for (const [key, value] of Object.entries(session)) vi.stubEnv(key, value);
    vi.stubEnv('CLAUDE_CONFIG_DIR', 'custom-claude');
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
      expect(options?.env).toMatchObject({ ...session, ANTHROPIC_API_KEY: 'provider test key', CLAUDE_CONFIG_DIR: join(process.cwd(), 'custom-claude') });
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
