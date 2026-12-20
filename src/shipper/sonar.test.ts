import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import type { Fetch } from './remote.js';
import type { GithubSettings } from './settings.js';
import { gateTimeout, gateWait, shortGateTimeout, sonarCloud } from './sonar.js';

const settings: GithubSettings = { mode: 'github', repo: 'example/fork', stateDir: 'none', target: 'demo', token: 'fake-token', sonarProject: 'demo' };
const sha = 'fake-sha';
const urlText = (url: Parameters<typeof fetch>[0]) => typeof url === 'string' ? url : 'url' in url ? url.url : url.href;

it('tolerates one failed gate request and confirms the exact SHA', async () => {
  let time = 0;
  const fetcher = vi.fn(() => Promise.resolve(Response.json({ pullRequests: [{ key: '1', commit: { sha }, analysisDate: 'now', status: { qualityGateStatus: 'OK' } }] })))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ pullRequests: [{ key: '1', commit: { sha }, analysisDate: 'now', status: { qualityGateStatus: 'OK' } }] }))
    .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK' } }));
  const sonar = sonarCloud(settings, fetcher, { now: () => time, wait: (ms) => { time += ms; return Promise.resolve(); } });
  expect(await sonar.gate(1, sha, gateTimeout)).toEqual({ verdict: 'passed', noAnalysis: false });
  expect(time).toBe(15_000);
});

it.each([true, false])('polls for a slow gate up to its deadline (arrives in time: %s)', async (inTime) => {
  const arrival = inTime ? gateTimeout - 15_000 : gateTimeout;
  let time = 0;
  const waits: number[] = [];
  const gateStatus = (url: Parameters<typeof fetch>[0]) => (typeof url === 'string' ? url : 'url' in url ? url.url : url.href).includes('project_status');
  const fetcher = vi.fn((url: Parameters<typeof fetch>[0]) => Promise.resolve(gateStatus(url)
    ? Response.json({ projectStatus: { status: 'OK' } })
    : Response.json({ pullRequests: time < arrival ? [] : [{ key: '1', commit: { sha }, analysisDate: 'now', status: { qualityGateStatus: 'OK' } }] })));
  const sonar = sonarCloud(settings, fetcher, { now: () => time, wait: (ms) => { waits.push(ms); time += ms; return Promise.resolve(); } });
  expect(await sonar.gate(1, sha, gateTimeout)).toEqual({ verdict: inTime ? 'passed' : 'no-verdict', noAnalysis: !inTime });
  expect(time).toBe(arrival);
  expect(waits).toEqual(Array<number>(arrival / 15_000).fill(15_000));
  expect(fetcher.mock.calls.filter(([url]) => gateStatus(url))).toHaveLength(inTime ? 1 : 0);
});

it('discards stale analysis and confirms a failed gate with its exact reasons', async () => {
  let time = 0;
  const analysis = (analysisDate: string, status = 'ERROR', commit = sha) =>
    Response.json({ pullRequests: [{ key: '1', commit: { sha: commit }, analysisDate, status: { qualityGateStatus: status } }] });
  const gate = () => Response.json({ projectStatus: { status: 'ERROR', conditions: [
    { status: 'OK', metricKey: 'ignored' }, { status: 'ERROR', metricKey: 'new_coverage', actualValue: '72', errorThreshold: '80' }, { status: 'ERROR' },
  ] } });
  const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(analysis('latest')))
    .mockResolvedValueOnce(analysis('old commit', 'OK', 'other'))
    .mockResolvedValueOnce(analysis('first'))
    .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK' } }))
    .mockResolvedValueOnce(analysis('first')).mockResolvedValueOnce(gate()).mockResolvedValueOnce(analysis('latest'))
    .mockResolvedValueOnce(analysis('latest')).mockResolvedValueOnce(gate());
  const sonar = sonarCloud({ ...settings, sonarToken: 'fixture-token' }, fetcher, { now: () => time, wait: (ms) => { time += ms; return Promise.resolve(); } });
  expect(await sonar.gate(1, sha, 0)).toEqual({ verdict: 'no-verdict', noAnalysis: true });
  expect(fetcher).not.toHaveBeenCalled();
  expect(await sonar.gate(1, sha, gateTimeout)).toEqual({ verdict: 'failed', noAnalysis: false,
    reason: 'SonarQube quality gate failed: new_coverage: 72 (threshold 80); metric: unknown (threshold unknown).' });
  expect(time).toBe(45_000);
  const confirmations = fetcher.mock.calls.filter(([url]) => urlText(url).includes('pullRequest=1'));
  expect(confirmations).toHaveLength(3);
  expect(confirmations.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
});

it('gives an analysis without a gate one minute and gathers paginated issues', async () => {
  let time = 0;
  const issue = { key: 'one', component: 'demo:src/test.ts', rule: 'rule', message: 'Add an assertion.' };
  const fetcher = vi.fn<typeof fetch>((url) => Promise.resolve(urlText(url).includes('issues')
    ? Response.json(urlText(url).includes('p=1&') ? { paging: { total: 2 }, issues: [issue] } : { issues: [{ ...issue, key: 'two', line: 4 }] })
    : Response.json({ pullRequests: [{ key: '1', commit: { sha }, analysisDate: 'now', status: { qualityGateStatus: 'NONE' } }] })));
  const sonar = sonarCloud(settings, fetcher, { now: () => time, wait: (ms) => { time += ms; return Promise.resolve(); } });
  expect(await sonar.gate(1, sha, gateTimeout)).toEqual({ verdict: 'no-verdict', noAnalysis: false });
  expect(time).toBe(60_000);
  expect(await sonar.issues(1)).toEqual([{ ...issue, line: null }, { ...issue, key: 'two', line: 4 }]);
});

it.each([401, 403])('surfaces a SonarQube gate access refusal (HTTP %s) without polling again', async (status) => {
  const wait = vi.fn(() => Promise.resolve());
  const fetcher = vi.fn<Fetch>(() => Promise.resolve(new Response(null, { status })));
  const sonar = sonarCloud(settings, fetcher, { now: () => 0, wait });
  await expect(sonar.gate(1, sha, gateTimeout)).rejects.toThrow(`SonarQube returned HTTP ${String(status)}. Check the token`);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(wait).not.toHaveBeenCalled();
});

it('only reports an outage after two minutes of failed polls', async () => {
  let time = 0;
  const sonar = sonarCloud(settings, () => Promise.resolve(new Response(null, { status: 503 })),
    { now: () => time, wait: (ms) => { time += ms; return Promise.resolve(); } });
  await expect(sonar.gate(1, sha, gateTimeout)).rejects.toThrow('two minutes');
  expect(time).toBe(shortGateTimeout);
});

it('shortens the wait after two consecutive unanswered PRs in this shift', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-gate-'));
  const date = '2026-07-11';
  try {
    for (const epoch of [date, `${date}-2`]) {
      const journal = await openScoutJournal(dir, 'ship:demo', epoch);
      try { await journal.run([activity('gate-result:src/add/index.ts', () => ({ result: { verdict: 'no-verdict', noAnalysis: true } }))]); }
      finally { journal.close(); }
    }
    expect(await gateWait(dir, 'demo', date)).toEqual({ wait: shortGateTimeout, announce: true });
    expect(await gateWait(dir, 'demo', '2026-07-12')).toEqual({ wait: gateTimeout, announce: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
