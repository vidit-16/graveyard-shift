import { posix } from 'node:path';
import { jsonClient, type Fetch } from '../shipper/remote.js';

export type SonarMetrics = { complexity: number; uncovered: number | null; bugs: number; hotspots: number; smells: number };
export const emptyMetrics = (): SonarMetrics => ({ complexity: 0, uncovered: null, bugs: 0, hotspots: 0, smells: 0 });
type Paging = { total?: number };
type Component = { key: string; path?: string; measures?: { metric: string; value: string }[] };

function value(component: Component, metric: string) {
  const text = component.measures?.find((item) => item.metric === metric)?.value;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function relative(raw: string, packageDir: string) {
  const prefix = posix.normalize(packageDir.replaceAll('\\', '/')).replace(/\/$/, '');
  const path = raw.replaceAll('\\', '/');
  return prefix !== '.' && path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : path;
}

export async function sonarMetrics(project: string, packageDir: string, fetcher: Fetch) {
  const request = jsonClient('SonarQube', 'https://sonarcloud.io', fetcher, {}, []);
  const pageSize = 500;
  async function pages<T extends { paging?: Paging }>(path: string, query: Record<string, string>, select: (data: T) => readonly unknown[], use: (data: T) => void) {
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({ ...query, p: String(page), ps: String(pageSize) });
      const data = await request<T>(`${path}?${params.toString()}`);
      const count = select(data).length;
      use(data);
      if (!count || page * pageSize >= (data.paging?.total ?? count)) return;
    }
  }
  const metrics = new Map<string, SonarMetrics>();
  const files = new Map<string, string>();
  const entry = (file: string) => {
    const scores = metrics.get(file) ?? emptyMetrics();
    metrics.set(file, scores);
    return scores;
  };
  await pages<{ components: Component[]; paging?: Paging }>('/api/measures/component_tree',
    { component: project, qualifiers: 'FIL', metricKeys: 'cognitive_complexity,uncovered_lines,code_smells' }, (data) => data.components, ({ components }) => {
      for (const component of components) {
        if (!component.path) continue;
        const file = relative(component.path, packageDir);
        files.set(component.key, file);
        Object.assign(entry(file), { complexity: value(component, 'cognitive_complexity') ?? 0, uncovered: value(component, 'uncovered_lines'), smells: value(component, 'code_smells') ?? 0 });
      }
    });
  const fileFor = (component: string) => files.get(component) ?? (component.startsWith(`${project}:`) ? relative(component.slice(project.length + 1), packageDir) : null);
  type Finding = { component: string };
  await pages<{ issues: Finding[]; paging?: Paging }>('/api/issues/search', { componentKeys: project, resolved: 'false', types: 'BUG' },
    (data) => data.issues, ({ issues }) => { for (const { component } of issues) { const file = fileFor(component); if (file) entry(file).bugs++; } });
  await pages<{ hotspots: Finding[]; paging?: Paging }>('/api/hotspots/search', { projectKey: project, status: 'TO_REVIEW' },
    (data) => data.hotspots, ({ hotspots }) => { for (const { component } of hotspots) { const file = fileFor(component); if (file) entry(file).hotspots++; } });
  // Some public/automatic analyses do not expose their revision. That does not invalidate their metrics.
  const params = new URLSearchParams({ project, ps: '1' });
  const history = await request<{ analyses?: { revision?: string }[] }>(`/api/project_analyses/search?${params.toString()}`).catch(() => null);
  const revision = history?.analyses?.[0]?.revision;
  return { metrics, revision: typeof revision === 'string' && /^[a-f\d]{7,64}$/i.test(revision) ? revision : null };
}
