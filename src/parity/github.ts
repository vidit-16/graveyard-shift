import type { Env } from '../config.js';
import { loadTarget } from '../scout/target.js';
import { HttpError, jsonClient, type Fetch } from '../shipper/remote.js';
import { repoPattern } from '../shipper/settings.js';
import { sonarCloud } from '../shipper/sonar.js';
import type { Report } from './records.js';

type Pull = { number: number; state: string; merged: boolean; changed_files: number; head: { ref: string; sha: string } };
type ChangedFile = { filename: string; previous_filename?: string };
type Request = ReturnType<typeof jsonClient>;

async function* pages<T>(request: Request, path: string, query: Record<string, string> = {}) {
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ ...query, page: String(page), per_page: '100' });
    const items = await request<T[]>(`${path}?${params.toString()}`);
    if (!Array.isArray(items)) throw new Error('GitHub returned an invalid list.');
    yield* items;
    if (items.length < 100) return;
  }
}

const testFile = (file: string) => file === 'test.ts' || file.endsWith('/test.ts');

export async function checkGitHub(report: Report, env: Env, cwd: string, fetcher: Fetch) {
  const repo = env.GS_SHIP_REPO?.trim();
  if (!repo || !repoPattern.test(repo) || repo.endsWith('/.') || repo.endsWith('/..')) {
    throw new Error('Set GS_SHIP_REPO to an owner/name.');
  }
  const token = env.GS_GITHUB_TOKEN?.trim() ?? '';
  const sonarToken = env.GS_SONAR_TOKEN?.trim();
  const secrets = [token, sonarToken].filter((value): value is string => Boolean(value));
  const request = jsonClient('GitHub', 'https://api.github.com', fetcher, {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }, secrets);
  const pulls = `/repos/${repo}/pulls`;
  const issues: string[] = [];
  const reported = new Set<number>();
  const prefix = `graveyard-shift/${report.date}/`;
  for await (const pr of pages<Pull>(request, pulls, { state: 'all' })) {
    const ref = pr.head.ref;
    if (ref.startsWith(prefix) && /^[\w.-]+$/.test(ref.slice(prefix.length)) && !report.prs.some(({ number }) => number === pr.number)) {
      issues.push(`PR #${String(pr.number)} (${ref}) is missing from the report`);
    }
  }
  const observeGate = async (pr: Pull) => {
    const sonarProject = env.GS_SONAR_PROJECT?.trim() || loadTarget(cwd, report.target).sonarProject;
    if (!sonarProject) throw new Error('Set GS_SONAR_PROJECT to a SonarCloud project key.');
    return sonarCloud({ token, sonarProject, ...(sonarToken ? { sonarToken } : {}) }, fetcher).observeGate(pr.number, pr.head.sha);
  };
  for (const { number, url } of report.prs) {
    if (!number || url.toLowerCase() !== `https://github.com/${repo.toLowerCase()}/pull/${String(number)}`) {
      issues.push('Report contains a PR without a matching URL and number in GS_SHIP_REPO');
      continue;
    }
    const label = `PR #${String(number)}`;
    if (reported.has(number)) {
      issues.push(`${label} appears more than once in the report`);
      continue;
    }
    reported.add(number);
    const path = `${pulls}/${String(number)}`;
    let pr: Pull;
    try { pr = await request<Pull>(path); }
    catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      issues.push(`${label} does not exist or is not accessible`);
      continue;
    }
    if (pr.state !== 'open' && !pr.merged) issues.push(`${label} is not open or merged`);
    let files = 0;
    for await (const { filename, previous_filename } of pages<ChangedFile>(request, `${path}/files`)) {
      files++;
      if (!testFile(filename)) issues.push(`${label} changes non-test file ${filename}`);
      if (previous_filename && !testFile(previous_filename)) issues.push(`${label} renames non-test file ${previous_filename}`);
    }
    if (!files || files !== pr.changed_files) issues.push(`${label} does not have a complete, non-empty changed-file list`);
    try {
      const observation = await observeGate(pr);
      if (observation.verdict !== 'passed') issues.push(`${label} SonarQube ${observation.verdict === 'failed' ? 'failed' : 'has no confirmed passing gate for its head'}`);
    } catch {
      issues.push(`${label} SonarQube not checked (project or analysis unavailable)`);
    }
  }
  return issues;
}
