import { afterEach, expect, it, vi } from 'vitest';
import type { Target } from '../scout/target.js';
import { checkUpstream } from './upstream.js';

const repo = 'date-fns/date-fns';
const known = { function: 'eachHourOfInterval', note: 'Repeated hour', url: `https://github.com/${repo}/issues/4452` };
const withoutRepo: Target = { repo: 'unused', packageDir: '.', install: 'unused', addStryker: 'unused', mutate: [], testCommand: 'unused',
  knownIssues: [known, { ...known, function: 'unrelated' }] };
const target: Target = { ...withoutRepo, upstreamRepo: repo };
const raw = (number: number, state: string, kind: string) => ({ title: 'eachHourOfInterval', number, state, html_url: `https://github.com/${repo}/${kind}/${String(number)}` });
const response = (items: object[], total = items.length) => Response.json({ items, total_count: total, incomplete_results: false });

const issueQuery = `repo:${repo} is:issue in:title,body "eachHourOfInterval"`;
const pullQuery = `repo:${repo} is:pull-request in:title,body "eachHourOfInterval"`;
const unavailable = { status: 'upstream not checked', candidates: [], knownIssues: [known] };
const requestUrl = (url: Parameters<typeof fetch>[0]) => {
  if (typeof url !== 'string') throw new Error('Expected a string URL');
  return new URL(url);
};

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('searches open and closed issues and PRs, paginating without returning auth data', async () => {
  vi.stubEnv('GS_GITHUB_TOKEN', 'private-test-token');
  const fetch = vi.fn<typeof globalThis.fetch>((url) => {
    const { searchParams } = requestUrl(url);
    const query = searchParams.get('q');
    if (query === issueQuery) {
      return Promise.resolve(searchParams.get('page') === '1'
        ? response(Array.from({ length: 100 }, (_, n) => raw(n + 1, 'open', 'issues')), 101)
        : response([raw(101, 'closed', 'issues')], 101));
    }
    if (query === pullQuery) return Promise.resolve(response([raw(101, 'open', 'pull'), raw(102, 'closed', 'pull')]));
    return Promise.resolve(new Response("Query must include 'is:issue' or 'is:pull-request'", { status: 422 }));
  });
  vi.stubGlobal('fetch', fetch);
  const result = await checkUpstream(target, 'eachHourOfInterval');
  expect(result.status).toBe('checked');
  expect(result.knownIssues).toEqual([known]);
  expect(result.candidates.map(({ number }) => number)).toEqual(Array.from({ length: 102 }, (_, n) => n + 1));
  expect(result.candidates.slice(-2)).toEqual([
    { number: 101, state: 'closed', title: 'eachHourOfInterval', url: `https://github.com/${repo}/issues/101` },
    { number: 102, state: 'closed', title: 'eachHourOfInterval', url: `https://github.com/${repo}/pull/102` },
  ]);
  expect(JSON.stringify(result)).not.toContain('private-test-token');
  expect(fetch.mock.calls.map(([url, options]) => {
    const request = requestUrl(url);
    expect(request.origin + request.pathname).toBe('https://api.github.com/search/issues');
    expect(request.searchParams.get('per_page')).toBe('100');
    expect(options).toMatchObject({ headers: { Authorization: 'Bearer private-test-token' }, redirect: 'error' });
    return [request.searchParams.get('q'), request.searchParams.get('page')];
  })).toEqual([[issueQuery, '1'], [pullQuery, '1'], [issueQuery, '2']]);
});

it.each([issueQuery, pullQuery])('keeps configured matches when no repo is configured or only %s fails', async (failedQuery) => {
  vi.stubEnv('GS_GITHUB_TOKEN', '');
  const fail = vi.fn<() => Promise<Response>>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(Response.json({ incomplete_results: true, items: [], total_count: 0 }))
    .mockResolvedValueOnce(response([raw(1, 'unrecognizable', 'issues')]));
  const fetch = vi.fn<typeof globalThis.fetch>((url) => {
    const query = requestUrl(url).searchParams.get('q');
    if (query === failedQuery) return fail();
    return Promise.resolve(response([query === issueQuery ? raw(1, 'open', 'issues') : raw(2, 'open', 'pull')]));
  });
  vi.stubGlobal('fetch', fetch);
  expect(await checkUpstream(withoutRepo, 'eachHourOfInterval')).toEqual(unavailable);
  expect(fetch).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) expect(await checkUpstream(target, 'eachHourOfInterval')).toEqual(unavailable);
  expect(fail).toHaveBeenCalledTimes(4);
  expect(fetch).toHaveBeenCalledTimes(8);
  for (const [, options] of fetch.mock.calls) expect(options?.headers).not.toHaveProperty('Authorization');
});
