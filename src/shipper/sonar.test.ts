import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import type { GithubSettings } from './settings.js';
import { gateTimeout, gateWait, shortGateTimeout, sonarCloud } from './sonar.js';

const settings: GithubSettings = { mode: 'github', repo: 'example/fork', stateDir: 'none', target: 'demo', token: 'fake-token', sonarProject: 'demo' };
const sha = 'fake-sha';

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
