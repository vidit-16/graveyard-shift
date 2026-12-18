import { setTimeout } from 'node:timers/promises';
import type { Fetch } from './remote.js';
import { jsonClient } from './remote.js';
import type { GithubSettings } from './settings.js';

export type SonarVerdict = 'passed' | 'failed' | 'no-verdict';
export type GateClock = { now: () => number; wait: (ms: number) => Promise<unknown> };
export const gateClock: GateClock = { now: Date.now, wait: setTimeout };
export const gateTimeout = 10 * 60_000;
const interval = 15_000;

type Analysis = { key: string; status?: { qualityGateStatus?: string }; analysisDate: string; commit?: { sha?: string } };
type GateStatus = { projectStatus?: { status?: string } };
export type SonarIssue = { key: string; component: string; rule: string; line: number | null; message: string };
type Issues = { issues: SonarIssue[]; paging?: { total?: number } };

export function sonarCloud(settings: GithubSettings, fetcher: Fetch, clock = gateClock) {
  const project = settings.sonarProject;
  const headers = settings.sonarToken ? { Authorization: `Bearer ${settings.sonarToken}` } : {};
  const secrets = [settings.token, ...(settings.sonarToken ? [settings.sonarToken] : [])];
  const client = (fetch: Fetch, auth = {}) => jsonClient('SonarQube', 'https://sonarcloud.io', fetch, auth, secrets);
  const request = client(fetcher, headers);
  const query = (params: Record<string, string>) => new URLSearchParams(params).toString();
  return {
    async gate(number: number, sha: string, deadline: number): Promise<SonarVerdict> {
      if (clock.now() >= deadline) return 'no-verdict';
      const pullRequest = String(number);
      let noGateDeadline = Infinity;
      const until = () => Math.min(deadline, noGateDeadline);
      const send = client((url, init) => {
        const signal = AbortSignal.timeout(Math.max(1, until() - clock.now()));
        return fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
      });
      const analyses = `/api/project_pull_requests/list?${query({ project })}`;
      const current = async () => (await send<{ pullRequests: Analysis[] }>(analyses)).pullRequests.find((pr) => pr.key === pullRequest);
      while (clock.now() < until()) {
        try {
          const analysis = await current();
          if (analysis?.commit?.sha === sha) {
            const status = analysis.status?.qualityGateStatus;
            if (!status || status === 'NONE') noGateDeadline = Math.min(noGateDeadline, clock.now() + 60_000);
            else if (status === 'OK' || status === 'ERROR') {
              noGateDeadline = Infinity;
              const { projectStatus } = await send<GateStatus>(`/api/qualitygates/project_status?${query({ projectKey: project, pullRequest })}`);
              if (projectStatus?.status === status) {
                // The PR-wide gate is mutable. Reject it if the analysis changed during confirmation.
                const confirmed = await current();
                if (confirmed?.commit?.sha === sha && confirmed.analysisDate === analysis.analysisDate &&
                    confirmed.status?.qualityGateStatus === status && clock.now() < until()) return status === 'OK' ? 'passed' : 'failed';
              }
            }
          } else noGateDeadline = Infinity;
        } catch { /* No trustworthy answer yet, including transient service or permission errors. */ }
        const remaining = until() - clock.now();
        if (remaining > 0) await clock.wait(Math.min(remaining, interval));
      }
      return 'no-verdict';
    },
    async issues(number: number): Promise<SonarIssue[]> {
      const results: SonarIssue[] = [];
      for (let page = 1; ; page++) {
        const data = await request<Issues>(`/api/issues/search?${query({ componentKeys: project, pullRequest: String(number), resolved: 'false', p: String(page), ps: '100' })}`);
        results.push(...data.issues.map(({ key, component, rule, line, message }) => ({ key, component, rule, line: line ?? null, message })));
        if (!data.issues.length || results.length >= (data.paging?.total ?? results.length)) return results;
      }
    },
  };
}
