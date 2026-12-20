import { setTimeout } from 'node:timers/promises';
import { journalRecords } from '../journal.js';
import type { Fetch } from './remote.js';
import { isRemoteRefusal, jsonClient } from './remote.js';
import type { GithubSettings } from './settings.js';

export type SonarVerdict = 'passed' | 'failed' | 'no-verdict';
export type GateClock = { now: () => number; wait: (ms: number) => Promise<unknown> };
export const gateClock: GateClock = { now: Date.now, wait: setTimeout };
export const gateTimeout = 10 * 60_000;
const interval = 15_000;
export const shortGateTimeout = 2 * 60_000;
const outageTimeout = 2 * 60_000;
export type GateObservation = { verdict: SonarVerdict; noAnalysis: boolean; reason?: string };
export const shortGateNote = 'SonarQube returned no analysis for two consecutive PRs; future gates this night wait at most two minutes.';

export async function gateWait(stateDir: string, target: string, night?: string) {
  if (!night) return { wait: gateTimeout, announce: false };
  const rows = (await journalRecords(stateDir, `ship:${target}`)).filter(({ epochId, status }) =>
    status === 'succeeded' && (epochId === night || epochId.startsWith(`${night}-`)));
  if (rows.some(({ stepId }) => stepId === 'short-gate-wait')) return { wait: shortGateTimeout, announce: false };
  const recent = rows.filter(({ stepId }) => stepId.startsWith('gate-result:')).slice(-2);
  const announce = recent.length === 2 && recent.every(({ result }) => (result as GateObservation | null)?.noAnalysis === true);
  return { wait: announce ? shortGateTimeout : gateTimeout, announce };
}

type Analysis = { key: string; status?: { qualityGateStatus?: string }; analysisDate: string; commit?: { sha?: string } };
type GateStatus = { projectStatus?: { status?: string; conditions?: { status?: string; metricKey?: string; actualValue?: string; errorThreshold?: string }[] } };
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
    async gate(number: number, sha: string, deadline: number): Promise<GateObservation> {
      if (clock.now() >= deadline) return { verdict: 'no-verdict', noAnalysis: true };
      const pullRequest = String(number);
      let noGateDeadline = Infinity;
      let outage: number | null = null;
      let observed = false;
      const until = () => outage === null ? Math.min(deadline, noGateDeadline) : outage + outageTimeout;
      const send = client((url, init) => {
        const signal = AbortSignal.timeout(Math.max(1, until() - clock.now()));
        return fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
      });
      const analyses = `/api/project_pull_requests/list?${query({ project })}`;
      const current = async () => (await send<{ pullRequests: Analysis[] }>(analyses)).pullRequests.find((pr) => pr.key === pullRequest);
      async function confirm(analysis: Analysis, status: 'OK' | 'ERROR') {
        const { projectStatus } = await send<GateStatus>(`/api/qualitygates/project_status?${query({ projectKey: project, pullRequest })}`);
        if (projectStatus?.status !== status) return null;
        // The PR-wide gate is mutable. Reject it if the analysis changed during confirmation.
        const confirmed = await current();
        if (confirmed?.commit?.sha !== sha || confirmed.analysisDate !== analysis.analysisDate || confirmed.status?.qualityGateStatus !== status) return null;
        if (status === 'OK') return { verdict: 'passed', noAnalysis: false } as const;
        const conditions = (projectStatus.conditions ?? []).filter(({ status }) => status === 'ERROR').map(({ metricKey, actualValue, errorThreshold }) =>
          `${metricKey ?? 'metric'}: ${actualValue ?? 'unknown'} (threshold ${errorThreshold ?? 'unknown'})`);
        return { verdict: 'failed', noAnalysis: false, reason: `SonarQube quality gate failed${conditions.length ? `: ${conditions.join('; ')}` : ''}.` } as const;
      }
      async function poll() {
        const analysis = await current();
        if (analysis?.commit?.sha !== sha) { noGateDeadline = Infinity; return null; }
        observed = true;
        const status = analysis.status?.qualityGateStatus;
        if (!status || status === 'NONE') noGateDeadline = Math.min(noGateDeadline, clock.now() + 60_000);
        if (status !== 'OK' && status !== 'ERROR') return null;
        noGateDeadline = Infinity;
        return confirm(analysis, status);
      }
      while (clock.now() < until()) {
        try {
          const verdict = await poll();
          outage = null;
          if (verdict && clock.now() < until()) return verdict;
        } catch (error) {
          if (isRemoteRefusal(error)) throw error;
          outage ??= clock.now();
        }
        const remaining = until() - clock.now();
        if (remaining > 0) await clock.wait(Math.min(remaining, interval));
      }
      if (outage !== null) throw new Error('SonarQube gate requests failed for two minutes.');
      return { verdict: 'no-verdict', noAnalysis: !observed };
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
