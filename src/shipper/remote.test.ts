import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { Command } from '../scout/runner.js';
import { fixtureRepo, git } from './fixture.test-support.js';
import { githubAccess, isRemoteRefusal, localRemote, type Fetch } from './remote.js';
import { parseShipSettings } from './settings.js';

const token = 'a-fake-token-for-this-test';
const target = 'https://github.com/alice/project.git';
const settings = { mode: 'github', stateDir: '.', target: 'project', repo: 'alice/project', token, sonarProject: 'project' } as const;
const info = { full_name: 'alice/project', fork: true, parent: { full_name: 'upstream/project' }, default_branch: 'trunk', owner: { login: 'alice' } };
const head = 'graveyard-shift/2026-01-02/add';
const sha = 'a'.repeat(40);

it('defaults to local and validates GitHub settings without printing malformed values', () => {
  expect(parseShipSettings({}).mode).toBe('local');
  expect(() => parseShipSettings({ GS_SHIP: 'unknown' })).toThrow('GS_SHIP must be local or github');
  expect(() => parseShipSettings({ GS_SHIP: 'github', GS_SHIP_REPO: `https://${token}@github.com/alice/project` })).toThrow('must be an owner/name');
});

it('refuses the wrong target before contacting GitHub; refuses the parent and another user’s fork', async () => {
  const fetcher = vi.fn<Fetch>(() => Promise.resolve(Response.json({ ...info, fork: false })));
  await expect(githubAccess(settings, 'https://github.com/upstream/project', fetcher)).rejects.toThrow('match');
  expect(fetcher).not.toHaveBeenCalled();
  await expect(githubAccess(settings, target, fetcher)).rejects.toThrow('requires a fork');
  fetcher.mockImplementation((url) => Promise.resolve(Response.json(url instanceof URL && url.pathname === '/user' ? { login: 'bob' } : info)));
  await expect(githubAccess(settings, target, fetcher)).rejects.toThrow('owner');
});

it('uses REST and one-command Git authentication without credentials in URLs, arguments, or errors', async () => {
  const fetcher = vi.fn<Fetch>(async (url, init) => {
    await Promise.resolve();
    if (!(url instanceof URL)) throw new Error('Expected a URL.');
    const parsed = url;
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(parsed.href).not.toContain(token);
    if (parsed.pathname === '/user') return Response.json({ login: 'alice' });
    if (parsed.pathname.endsWith('/pulls') && init?.method === 'GET') {
      expect(parsed.searchParams.get('head')).toBe(`alice:${head}`);
      expect(parsed.searchParams.get('state')).toBe('open');
      return Response.json([]);
    }
    if (parsed.pathname.endsWith('/pulls')) {
      expect(init?.body).toBe(JSON.stringify({ head, base: 'trunk', title: 'Add tests.', body: 'They pass.' }));
      return Response.json({ number: 12 });
    }
    return Response.json(info);
  });
  const run = vi.fn(async (cmd: Command) => {
    await Promise.resolve();
    expect(cmd.args.join(' ')).not.toContain(token);
    expect(cmd.env?.GIT_CONFIG_COUNT).toBe('5');
    expect(cmd.env?.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`);
    if (cmd.args[0] === 'ls-remote') return `${sha}\trefs/heads/${head}\n`;
    throw new Error(`Unsafe underlying error: ${token}`);
  });
  const remote = (await githubAccess(settings, target, fetcher))('.', { run });
  expect(await remote.branch(head)).toBe(sha);
  await expect(remote.push(head, sha)).rejects.toThrow(/^Remote Git push failed\.$/);
  expect(await remote.find(head)).toBeNull();
  expect(await remote.open(head, 'Add tests.', 'They pass.')).toEqual({ number: 12, url: 'https://github.com/alice/project/pull/12' });
  fetcher.mockRejectedValue(new Error(token));
  await expect(remote.find(head)).rejects.toThrow(/^GitHub request failed\.$/);
});

it('finds an open PR with the same test change on a different branch, not a similar patch', async () => {
  const branch = { ref: 'existing', sha, repo: { full_name: settings.repo } };
  const base = { ref: info.default_branch, sha: 'b'.repeat(40) };
  const path = 'src/add/test.ts';
  const patch = '@@ -1 +1,2 @@\n existing\n+new test';
  const fetcher = vi.fn<Fetch>((input) => {
    if (!(input instanceof URL)) throw new Error('Expected URL.');
    if (input.pathname === '/user') return Promise.resolve(Response.json({ login: 'alice' }));
    if (input.pathname.endsWith('/pulls')) {
      expect(input.searchParams.get('state')).toBe('open');
      return Promise.resolve(Response.json([{ number: 1, head: branch, base }, { number: 2, head: branch, base }]));
    }
    if (input.pathname.endsWith('/files')) return Promise.resolve(Response.json([{ filename: path, status: 'modified',
      patch: input.pathname.endsWith('/1/files') ? `${patch} ` : patch }]));
    return Promise.resolve(Response.json(info));
  });
  const remote = (await githubAccess(settings, target, fetcher))('.', { run: () => Promise.reject(new Error('Unexpected Git command.')) });
  expect(await remote.findChange?.({ base: 'c'.repeat(40), path, blob: 'd'.repeat(40), patch })).toEqual({
    pr: { number: 2, url: 'https://github.com/alice/project/pull/2' }, head: 'existing', sha, sameBase: false,
  });
});

it.each([
  ['fatal: Authentication failed', true],
  ['remote: Repository not found.', true],
  ['fatal: The requested URL returned error: 403', true],
  ['remote: secondary rate limit\nfatal: The requested URL returned error: 403', false],
  ['fatal: The requested URL returned error: 503', false],
])('classifies Git failures without retaining the original error (%s)', async (detail, permanent) => {
  const fetcher = vi.fn<Fetch>((url) => Promise.resolve(Response.json(url instanceof URL && url.pathname === '/user' ? { login: 'alice' } : info)));
  const remote = (await githubAccess(settings, target, fetcher))('.', {
    run: () => Promise.reject(new Error(`${detail}: ${token}`)),
  });
  const pushed = remote.push(head, sha);
  await expect(pushed).rejects.toThrow(permanent ? 'Remote Git push was refused' : 'Remote Git push failed.');
  await expect(pushed).rejects.not.toThrow(token);
  await expect(pushed).rejects.not.toHaveProperty('cause');
  expect(isRemoteRefusal(await pushed.catch((error: unknown) => error))).toBe(permanent);
});

it('surfaces fetch failures and confirms the fetched SHA on retry', async () => {
  const fetcher = vi.fn<Fetch>((url) => Promise.resolve(Response.json(url instanceof URL && url.pathname === '/user' ? { login: 'alice' } : info)));
  const run = vi.fn<(request: Command) => Promise<string>>()
    .mockRejectedValueOnce(new Error(token)).mockResolvedValueOnce('').mockResolvedValueOnce(`${sha}\n`);
  const remote = (await githubAccess(settings, target, fetcher))('.', { run });
  await expect(remote.fetchHead(head, sha)).rejects.toThrow(/^Remote Git fetch failed\.$/);
  await expect(remote.fetchHead(head, sha)).resolves.toBeUndefined();
  expect(run.mock.calls.map(([request]) => request.args[0])).toEqual(['fetch', 'fetch', 'rev-parse']);
});

it('publishes a branch and one Markdown PR through the local transport', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-local-remote-'));
  try {
    const repo = join(dir, 'repo');
    const commit = await fixtureRepo(repo);
    // A backslash is a literal filename character on POSIX, not a separator.
    const state = join(dir, sep === '/' ? 'local\\state' : 'local state');
    const remotePath = join(state, 'remote', 'fixture.git').split(sep).join('/');
    let ref = '';
    const remote = await localRemote(state, 'fixture', repo, { async run({ args, cwd }) {
      await Promise.resolve();
      if (args[0] === 'init') return git(args, cwd);
      if (args[0] === 'push') {
        expect(args[1]).toBe('--');
        expect(args[2]).toBe(remotePath);
        ref = `${commit}\trefs/heads/${head}\n`;
        return '';
      }
      expect(args[2]).toBe('--');
      expect(args[3]).toBe(remotePath);
      return ref;
    } });
    expect(await remote.branch(head)).toBeNull();
    await remote.push(head, commit);
    expect(await remote.branch(head)).toBe(commit);
    const pr = await remote.open(head, 'Add tests.', 'They pass.');
    expect(await remote.find(head)).toEqual(pr);
    expect(await remote.open(head, 'Different.', 'No duplicate.')).toEqual(pr);
    expect(readFileSync(fileURLToPath(pr.url), 'utf8')).toContain('They pass.');
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}, 60_000);
