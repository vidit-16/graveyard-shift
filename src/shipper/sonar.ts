import { setTimeout } from 'node:timers/promises';
import type { Fetch } from './remote.js';
import { jsonClient } from './remote.js';
import type { GithubSettings } from './settings.js';

export type SonarVerdict = 'passed' | 'failed' | 'no-verdict';
export type GateClock = { now: () => number; wait: (ms: number) => Promise<unknown> };
export const gateClock: GateClock = { now: Date.now, wait: setTimeout };
export const gateTimeout = 10 * 60_000;
const interval = 15_000;

type Task = { id?: string; analysisId?: string; status?: string; pullRequest?: string; componentKey?: string; revision?: string; scannerContext?: string };
type GateStatus = { projectStatus?: { status?: string } };
export type SonarIssue = { key: string; component: string; rule: string; line: number | null; message: string };
type Issues = { issues: SonarIssue[]; paging?: { total?: number } };

export function sonarCloud(settings: GithubSettings, fetcher: Fetch, clock = gateClock) {
  const project = settings.sonarProject;
  const headers = settings.sonarToken ? { Authorization: `Bearer ${settings.sonarToken}` } : {};
  const secrets = [settings.token, ...(settings.sonarToken ? [settings.sonarToken] : [])];
  const client = (fetch: Fetch) => jsonClient('SonarQube', 'https://sonarcloud.io', fetch, headers, secrets);
  const request = client(fetcher);
  const query = (params: Record<string, string>) => new URLSearchParams(params).toString();
  return {
    async gate(number: number, sha: string, deadline: number): Promise<SonarVerdict> {
      if (clock.now() >= deadline) return 'no-verdict';
      const pullRequest = String(number);
      const signal = AbortSignal.timeout(Math.max(1, deadline - clock.now()));
      const send = client((url, init) => fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }));
      while (clock.now() < deadline) {
        try {
          const { projectStatus } = await send<GateStatus>(`/api/qualitygates/project_status?${query({ projectKey: project, pullRequest })}`);
          const status = projectStatus?.status;
          if (status === 'OK' || status === 'ERROR' || status === 'NONE') {
            const { current } = await send<{ current?: Task }>(`/api/ce/component?${query({ component: project, pullRequest })}`);
            if (current?.id && current.status === 'SUCCESS') {
              const { task } = await send<{ task?: Task }>(`/api/ce/task?${query({ id: current.id, additionalFields: 'scannerContext' })}`);
              const revision = task?.revision ?? /^\s*sonar\.scm\.revision=([0-9a-f]+)\s*$/m.exec(task?.scannerContext ?? '')?.[1];
              if (task?.id === current.id && task.status === 'SUCCESS' && task.componentKey === project && task.pullRequest === pullRequest &&
                  task.analysisId && revision === sha) {
                // Check the immutable analysis too: the PR status can change between these requests.
                const pinned = await send<GateStatus>(`/api/qualitygates/project_status?${query({ analysisId: task.analysisId })}`);
                if (clock.now() < deadline && pinned.projectStatus?.status === status) {
                  return status === 'OK' ? 'passed' : status === 'ERROR' ? 'failed' : 'no-verdict';
                }
              }
            }
          }
        } catch { /* No trustworthy answer yet, including transient service or permission errors. */ }
        const remaining = deadline - clock.now();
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
