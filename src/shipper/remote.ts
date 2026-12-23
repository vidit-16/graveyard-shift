import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { shortHash } from '../scout/batches.js';
import { CommandTimeout } from '../scout/processes.js';
import type { Command, Runner } from '../scout/runner.js';
import { commitPattern } from '../scout/setup.js';
import { repoPattern, type ShipSettings } from './settings.js';

export type PullRequest = { number: number | null; url: string; openedAt?: number };
export type TestChange = { base: string; path: string; blob: string; patch: string };
export type ExistingPR = { pr: PullRequest; head: string; sha: string; sameBase: boolean };
export type Label = 'sonarqube-passed' | 'needs-you';
export type Remote = {
  branch(head: string): Promise<string | null>;
  push(head: string, sha: string): Promise<void>;
  find(head: string): Promise<PullRequest | null>;
  findChange?(change: TestChange): Promise<ExistingPR | null>;
  fetchHead(head: string, sha: string): Promise<void>;
  open(head: string, title: string, body: string): Promise<PullRequest>;
  label(pr: PullRequest, label: Label): Promise<void>;
};

export type Fetch = typeof fetch;

export class HttpError extends Error {
  readonly refusal: boolean;

  constructor(readonly status: number, name: string, rateLimited: boolean) {
    const advice = status === 401 || (status === 403 && !rateLimited) ? ' Check the token and its permissions.'
      : status === 404 ? ' Check that the resource exists and is accessible.' : '';
    super(`${name} returned HTTP ${String(status)}.${advice}`);
    this.refusal = advice !== '';
  }
}

class GitRefusal extends Error {}

export function isRemoteRefusal(error: unknown): error is Error {
  return error instanceof GitRefusal || (error instanceof HttpError && error.refusal);
}

async function isRateLimited(response: Response) {
  if (response.status !== 403) return false;
  if (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0') return true;
  // GitHub can report a secondary rate limit without Retry-After. Never retain the body in the error.
  return (await response.text().catch(() => '')).toLowerCase().includes('rate limit');
}

export function jsonClient(name: string, base: string, fetcher: Fetch, headers: Record<string, string>, secrets: string[]) {
  return async <T>(path: string, method = 'GET', payload?: unknown): Promise<T> => {
    let response: Response;
    try {
      response = await fetcher(new URL(path, base), { method, redirect: 'error', headers,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(15_000) });
    } catch { throw new Error(`${name} request failed.`); }
    if (!response.ok) throw new HttpError(response.status, name, await isRateLimited(response));
    try {
      const data = await response.text();
      if (secrets.some((secret) => data.includes(secret))) throw new Error('Secret in response.');
      return JSON.parse(data) as T;
    } catch { throw new Error(`${name} returned an invalid response.`); }
  };
}

export function repoFromTarget(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return;
    const repo = url.pathname.slice(1).replace(/\.git$/, '');
    if (repoPattern.test(repo)) return repo;
  } catch { /* Non-GitHub URLs are allowed only in local mode. */ }
}

function authEnv(token: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.keys(process.env).filter((key) => /^GIT_(?:TRACE|CURL_VERBOSE|CONFIG_)/i.test(key)).map((key) => [key, undefined])),
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '5',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false',
    // Do not let hooks installed during target setup inherit authenticated Git's environment.
    GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_KEY_4: 'http.sslVerify', GIT_CONFIG_VALUE_4: 'true', GIT_SSL_NO_VERIFY: undefined,
  };
}

/** Check repository identity before cloning, installing, or invoking an agent. */
export async function githubAccess(settings: Extract<ShipSettings, { mode: 'github' }>, targetRepo: string, fetcher: Fetch) {
  const { repo, token, sonarToken } = settings;
  if (repoFromTarget(targetRepo)?.toLowerCase() !== repo.toLowerCase()) {
    throw new Error('GS_SHIP_REPO must match the GitHub repository in the target file.');
  }
  const request = jsonClient('GitHub', 'https://api.github.com', fetcher, {
    Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  }, [token, Buffer.from(`x-access-token:${token}`).toString('base64'), ...(sonarToken ? [sonarToken] : [])]);
  const root = `/repos/${repo}`;
  const info = await request<{ full_name?: string; fork?: boolean; parent?: { full_name?: string }; default_branch?: string; owner?: { login?: string } }>(root);
  if (info.full_name?.toLowerCase() !== repo.toLowerCase() || info.fork !== true || !info.parent?.full_name ||
      info.parent.full_name.toLowerCase() === repo.toLowerCase() || !info.default_branch) {
    throw new Error('Shipping requires a fork, not its parent or a renamed repository.');
  }
  const user = await request<{ login?: string }>('/user');
  if (!user.login || user.login.toLowerCase() !== info.owner?.login?.toLowerCase()) {
    throw new Error('GS_GITHUB_TOKEN must belong to the owner of the fork.');
  }
  const base = info.default_branch;
  const owner = repo.split('/')[0] ?? '';
  const toPR = (data: { number?: number; created_at?: string }): PullRequest => {
    if (!data.number || !Number.isSafeInteger(data.number) || data.number < 1) throw new Error('GitHub returned an invalid pull request.');
    const openedAt = Date.parse(data.created_at ?? '');
    return { number: data.number, url: `https://github.com/${repo}/pull/${String(data.number)}`,
      ...(Number.isFinite(openedAt) ? { openedAt } : {}) };
  };
  type PR = { number?: number; created_at?: string; base?: { ref?: string; sha?: string };
    head?: { ref?: string; sha?: string; repo?: { full_name?: string } } };
  const ownHead = (pr: PR) => pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
  return (cwd: string, runner: Runner): Remote => ({
    ...gitActions(runner, cwd, `https://github.com/${repo}.git`, token),
    async find(head) {
      const query = new URLSearchParams({ state: 'open', head: `${owner}:${head}` });
      const prs = await request<PR[]>(`${root}/pulls?${query.toString()}`);
      const match = prs.find((pr) => pr.head?.ref === head && ownHead(pr));
      return match ? toPR(match) : null;
    },
    async findChange(change) {
      for (let page = 1; ; page++) {
        const query = new URLSearchParams({ state: 'open', base, per_page: '100', page: String(page) });
        const prs = await request<PR[]>(`${root}/pulls?${query.toString()}`);
        for (const entry of prs) {
          const head = entry.head?.ref;
          const sha = entry.head?.sha;
          if (!ownHead(entry) || !head || !sha || !commitPattern.test(sha) || entry.base?.ref !== base) continue;
          const pr = toPR(entry);
          const files = await request<{ filename?: string; status?: string; sha?: string; patch?: string }[]>(`${root}/pulls/${String(pr.number)}/files?per_page=2`);
          const [file] = files;
          if (files.length !== 1 || file?.filename !== change.path || file.status !== 'modified') continue;
          const sameBase = entry.base.sha === change.base;
          if ((sameBase && file.sha === change.blob) || (change.patch !== '' && file.patch?.replace(/\r?\n$/, '') === change.patch)) {
            return { pr, head, sha, sameBase };
          }
        }
        if (prs.length < 100) return null;
      }
    },
    async open(head, title, body) {
      return toPR(await request(`${root}/pulls`, 'POST', { head, base, title, body }));
    },
    async label(pr, label) {
      const endpoint = `${root}/issues/${String(pr.number)}/labels`;
      const labels = await request<{ name: string }[]>(`${endpoint}?per_page=100`);
      if (labels.some(({ name }) => name === label)) return;
      try { await request(`${root}/labels/${label}`); }
      catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
        try {
          const color = label === 'sonarqube-passed' ? '0e8a16' : 'fbca04';
          await request(`${root}/labels`, 'POST', { name: label, color });
        } catch (createError) {
          if (!(createError instanceof HttpError) || createError.status !== 422) throw createError;
          await request(`${root}/labels/${label}`); // Another client may have created it.
        }
      }
      await request(endpoint, 'POST', { labels: [label] });
    },
  });
}

function safeGitFailure(command: string | undefined, error: unknown) {
  if (error instanceof CommandTimeout) return error;
  const action = `Remote Git ${command ?? 'command'}`;
  const detail = error instanceof Error ? error.message.toLowerCase() : '';
  const status = /returned error: (401|403|404)\b/.exec(detail)?.[1];
  if (status && (status !== '403' || !detail.includes('rate limit'))) {
    return new GitRefusal(`${action} was refused (HTTP ${status}). Check repository access and token permissions.`);
  }
  if (['authentication failed', 'remote: permission to ', 'write access to repository not granted', 'repository not found']
    .some((message) => detail.includes(message))) {
    return new GitRefusal(`${action} was refused. Check repository access and token permissions.`);
  }
  return new Error(`${action} failed.`);
}

function gitActions(runner: Runner, cwd: string, url: string, token?: string) {
  const git = async (args: string[]) => {
    const cmd: Command = { command: 'git', args, cwd, ...(token ? { env: authEnv(token) } : {}) };
    if (!token) return runner.run(cmd);
    try { return await runner.run(cmd); }
    catch (error) { throw safeGitFailure(args[0], error); }
  };
  return {
    async branch(head: string) {
      const ref = `refs/heads/${head}`;
      const result = await git(['ls-remote', '--refs', '--', url, ref]);
      if (!result.trim()) return null;
      const [sha, name] = result.trimEnd().split('\t');
      if (!sha || !commitPattern.test(sha) || name !== ref) throw new Error('Remote returned an invalid branch ref.');
      return sha;
    },
    async push(head: string, sha: string) { await git(['push', '--', url, `${sha}:refs/heads/${head}`]); },
    async fetchHead(head: string, sha: string) {
      await git(['fetch', '--no-tags', '--', url, `refs/heads/${head}`]);
      if ((await git(['rev-parse', 'FETCH_HEAD'])).trim() !== sha) throw new Error('The remote PR branch changed before repair.');
    },
  };
}

export async function localRemote(stateDir: string, name: string, cwd: string, runner: Runner): Promise<Remote> {
  const dir = join(stateDir, 'remote');
  const url = join(dir, `${name}.git`);
  mkdirSync(dir, { recursive: true });
  await runner.run({ command: 'git', args: ['init', '--bare', '--', url], cwd: dir });
  const file = (head: string) => join(dir, `${name}-${shortHash(head)}.md`);
  const pr = (head: string) => ({ number: null, url: pathToFileURL(file(head)).href, openedAt: statSync(file(head)).mtimeMs });
  return {
    ...gitActions(runner, cwd, url.split(sep).join('/')),
    find: (head) => Promise.resolve(existsSync(file(head)) ? pr(head) : null),
    open(head, title, body) {
      const path = file(head);
      if (!existsSync(path)) {
        writeFileSync(`${path}.tmp`, `# ${title}\n\nBranch: \`${head}\`\n\n${body}\n`);
        renameSync(`${path}.tmp`, path);
      }
      return Promise.resolve(pr(head));
    },
    label: () => Promise.reject(new Error('Local pull requests do not have a SonarQube gate.')),
  };
}
