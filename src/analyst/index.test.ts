import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { analysisScores, runAnalyst } from './index.js';
import { sonarMetrics } from './sonar.js';

const item: Survivor = { file: 'src/add/index.ts', line: 62, endLine: 62, column: 1, endColumn: 4, originalLine: 'x == y',
  mutatedLine: 'x != y', replacement: '!=', mutatorName: 'EqualityOperator', status: 'NoCoverage' };
const start = Date.parse('2026-07-11T20:00:00Z');

it.each([undefined, 'missing-project'])('keeps rankings when the Sonar project is %s', async (project) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gs-analyst-'));
  const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
  const log = vi.fn();
  try {
    const run = vi.fn(() => Promise.resolve(`\n${item.file}\0\n${item.file}\0`));
    const result = await runAnalyst({ stateDir, target: 'test', sha: 'abc', items: [item], packageDir: '.', start, runner: { run },
      ...(project ? { project } : {}), log, fetcher });
    expect(result).toMatchObject({ source: 'churn-and-mutation', survivors: { [survivorKey(item)]: 9 },
      files: { [item.file]: { score: 4, reason: 'changed 2 times this year' } } });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Git churn and mutation kind only'));
    expect(fetcher).toHaveBeenCalledTimes(project ? 1 : 0);
    expect(analysisScores(stateDir, 'test', 'abc')).toEqual(result.survivors);
    expect(analysisScores(stateDir, 'test', 'old')).toEqual({});
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

it('merges paginated file metrics with public findings even when revision history is unavailable', async () => {
  const fetcher = vi.fn<typeof fetch>((input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const page = url.searchParams.get('p');
    if (url.pathname.includes('component_tree')) return Promise.resolve(Response.json(page === '1'
      ? { paging: { total: 501 }, components: [{ key: 'missing-path' }, { key: 'add', path: 'pkg\\src\\add\\index.ts',
        measures: [{ metric: 'uncovered_lines', value: '8' }, { metric: 'cognitive_complexity', value: '-1' }] }] }
      : { components: [{ key: 'sub', path: 'src/sub/index.ts' }] }));
    if (url.pathname.includes('issues')) return Promise.resolve(Response.json({ issues: [{ component: 'demo:pkg/src/add/index.ts' }, { component: 'unknown' }] }));
    if (url.pathname.includes('hotspots')) return Promise.resolve(Response.json({ hotspots: [{ component: 'unknown' }, { component: 'sub' }] }));
    return Promise.resolve(new Response(null, { status: 503 }));
  });
  const result = await sonarMetrics('demo', 'pkg', fetcher);
  expect(result.revision).toBeNull();
  expect([...result.metrics]).toEqual([
    ['src/add/index.ts', { complexity: 0, uncovered: 8, bugs: 1, hotspots: 0, smells: 0 }],
    ['src/sub/index.ts', { complexity: 0, uncovered: null, bugs: 0, hotspots: 1, smells: 0 }],
  ]);
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it('uses Sonar measures and findings without inventing coverage for automatic analysis', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gs-analyst-'));
  const component = 'demo:pkgs/core/src/add/index.ts';
  const fetcher = vi.fn((url: URL | Request | string) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path === '/api/measures/component_tree') return Promise.resolve(Response.json({ components: [
      { key: component, path: `pkgs/core/${item.file}`, measures: [{ metric: 'cognitive_complexity', value: '41' }, { metric: 'code_smells', value: '4' }] },
    ] }));
    if (path === '/api/project_analyses/search') return Promise.resolve(Response.json({ analyses: [{ revision: 'a9739fb0123456789' }] }));
    if (path === '/api/issues/search') return Promise.resolve(Response.json({ issues: [{ component }, { component }] }));
    return Promise.resolve(Response.json({ hotspots: [{ component }] }));
  });
  try {
    const log = vi.fn();
    await runAnalyst({ stateDir, target: 'test', sha: 'abc', items: [item], packageDir: 'pkgs/core', start, runner: { run: () => Promise.resolve('') },
      project: 'demo', log, fetcher });
    expect(log).toHaveBeenCalledExactlyOnceWith(`ranked 1 survivor with SonarQube (demo, analysis of a9739fb01234; differs from Scout commit abc): first up ${item.file} (4 code smells, 2 bugs).`);
    const analysis = readFileSync(join(stateDir, 'analysis.json'), 'utf8');
    expect(analysis).toContain('complexity 41, changed 0 times this year, 2 open bugs, 1 open hotspots, no SonarQube coverage data');
    expect(analysisScores(stateDir, 'test', 'abc')[survivorKey(item)]).toBe(73);
    expect(fetcher).toHaveBeenCalledTimes(4);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
