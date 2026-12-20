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

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('searches open and closed issues and PRs, paginating without returning auth data', async () => {
  vi.stubEnv('GS_GITHUB_TOKEN', 'private-test-token');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(Array.from({ length: 100 }, (_, n) => raw(n + 1, 'open', 'issues')), 101))
    .mockResolvedValueOnce(response([raw(101, 'closed', 'pull')], 101));
  vi.stubGlobal('fetch', fetch);
  const result = await checkUpstream(target, 'eachHourOfInterval');
  expect(result.status).toBe('checked');
  expect(result.knownIssues).toEqual([known]);
  expect(result.candidates).toHaveLength(101);
  expect(result.candidates.at(-1)).toEqual({ number: 101, state: 'closed', title: 'eachHourOfInterval', url: `https://github.com/${repo}/pull/101` });
  expect(JSON.stringify(result)).not.toContain('private-test-token');
  for (const [index, [url, options]] of fetch.mock.calls.entries()) {
    if (typeof url !== 'string') throw new Error('Expected a string URL');
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe('https://api.github.com/search/issues');
    expect(request.searchParams.get('q')).toBe(`repo:${repo} in:title,body "eachHourOfInterval"`);
    expect(request.searchParams.get('page')).toBe(String(index + 1));
    expect(options).toMatchObject({ headers: { Authorization: 'Bearer private-test-token' }, redirect: 'error' });
  }
});

it('keeps configured matches when no repo is configured or an upstream search fails', async () => {
  vi.stubEnv('GS_GITHUB_TOKEN', '');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(Response.json({ incomplete_results: true, items: [], total_count: 0 }))
    .mockResolvedValueOnce(response([raw(1, 'unrecognizable', 'issues')]));
  vi.stubGlobal('fetch', fetch);
  const unavailable = { status: 'upstream not checked', candidates: [], knownIssues: [known] };
  expect(await checkUpstream(withoutRepo, 'eachHourOfInterval')).toEqual(unavailable);
  expect(fetch).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) expect(await checkUpstream(target, 'eachHourOfInterval')).toEqual(unavailable);
  expect(fetch.mock.calls[0]?.[1]?.headers).not.toHaveProperty('Authorization');
});
