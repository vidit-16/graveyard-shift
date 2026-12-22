import type { KnownIssue, Target } from '../scout/target.js';

export type UpstreamCandidate = { title: string; number: number; state: 'open' | 'closed'; url: string };
export type UpstreamSearch = { status: 'checked' | 'upstream not checked'; candidates: UpstreamCandidate[]; knownIssues: KnownIssue[] };

export async function checkUpstream(target: Target, name: string): Promise<UpstreamSearch> {
  const knownIssues = (target.knownIssues ?? []).filter((issue) => issue.function === name);
  const unavailable = { status: 'upstream not checked' as const, candidates: [], knownIssues };
  const repo = target.upstreamRepo;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[\w$-]+$/.test(name)) return unavailable;
  const token = process.env.GS_GITHUB_TOKEN?.trim();
  const [issues, pulls] = await Promise.all([
    search(repo, name, 'is:issue', token),
    search(repo, name, 'is:pull-request', token),
  ]);
  if (!issues || !pulls) return unavailable;
  const byNumber = new Map<number, UpstreamCandidate>();
  for (const candidate of [...issues, ...pulls]) {
    if (!byNumber.has(candidate.number)) byNumber.set(candidate.number, candidate);
  }
  return { status: 'checked', candidates: [...byNumber.values()], knownIssues };
}

async function search(repo: string, name: string, qualifier: 'is:issue' | 'is:pull-request', token: string | undefined): Promise<UpstreamCandidate[] | null> {
  try {
    const signal = AbortSignal.timeout(5000);
    const candidates: UpstreamCandidate[] = [];
    for (let page = 1; page <= 10; page++) {
      const query = new URLSearchParams({ q: `repo:${repo} ${qualifier} in:title,body "${name}"`, per_page: '100', page: String(page) });
      const response = await fetch(`https://api.github.com/search/issues?${query.toString()}`, {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal, redirect: 'error',
      });
      if (!response.ok) return null;
      const { items, incomplete_results: incomplete, total_count: total } = await response.json() as {
        items?: { title?: unknown; number?: unknown; state?: unknown; html_url?: unknown }[]; incomplete_results?: boolean; total_count?: number;
      };
      if (!Array.isArray(items) || incomplete || typeof total !== 'number' || total > 1000) return null;
      for (const { title, number, state, html_url: url } of items) {
        const root = `https://github.com/${repo.toLowerCase()}`;
        if (typeof title !== 'string' || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 ||
            (state !== 'open' && state !== 'closed') || typeof url !== 'string' ||
            ![`${root}/issues/${String(number)}`, `${root}/pull/${String(number)}`].includes(url.toLowerCase())) return null;
        candidates.push({ title, number, state, url });
      }
      if (candidates.length >= total) return candidates;
      if (!items.length) return null;
    }
    return null;
  } catch {
    // Search is advisory. Never log request details (including credentials) or interrupt a shift.
    return null;
  }
}
