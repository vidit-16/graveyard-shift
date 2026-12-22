import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import { openProofLedger, recordShipment } from '../ledger.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import type { GithubSettings } from '../shipper/settings.js';
import { checkPriorCoverage, priorCoverage } from './coverage.js';

it('excludes prior closed PRs unless retried, and rechecks reopened and merged PRs on later shifts', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gs-prs-'));
  const settings: GithubSettings = { stateDir, target: 'demo', mode: 'github', repo: 'owner/fork', token: 'fake-token', sonarProject: 'demo' };
  const url = 'https://github.com/owner/fork/pull/';
  const item: Survivor = { file: 'src/add/index.ts', line: 1, column: 1, endLine: 1, endColumn: 2, replacement: 'x', originalLine: 'a', mutatedLine: 'x',
    status: 'Survived', mutatorName: 'EqualityOperator' };
  try {
    const ledger = openProofLedger(stateDir);
    try {
      for (const number of [1, 2, 3, 4]) recordShipment(ledger, settings.target, 'github:owner/fork', {
        file: item.file, head: `head-${String(number)}`, sha: 'shipped', pr: { number, url: url + String(number) },
        gate: 'passed', survivors: [`survivor-${String(number)}`], dropped: [],
      });
    } finally { ledger.close?.(); }
    const previous = await openScoutJournal(stateDir, 'ship:demo', 'old');
    try {
      await previous.run([activity('plan', () => ({ result: { destination: 'github:owner/fork' } })),
        activity(`combined:${item.file}`, () => ({ result: { claims: [item] } })),
        activity(`pr-opened:${item.file}`, () => ({ result: { pr: { number: 5, url: url + '5' } } }))]);
    } finally { previous.close(); }
    let laterShift = false;
    const fetcher = vi.fn((input: URL | Request | string) => {
      const id = (input instanceof Request ? input.url : input.toString()).split('/').at(-1);
      if (id === '3') return Promise.resolve(new Response(null, { status: 503 }));
      const open = id === '1' || (id === '4' && laterShift);
      return Promise.resolve(Response.json({ state: open ? 'open' : 'closed', merged: id === '2', merged_at: id === '5' && laterShift ? 'later' : null }));
    });
    const start = Date.now() + 1000;
    const shift = { date: 'night', start, deadline: start + 500, max: null, roundSize: 8 };
    const legacy = { open: ['survivor-1'], merged: ['survivor-2'], unknown: ['survivor-3'], closed: [url + '4', url + '5'] };
    expect(await checkPriorCoverage(settings, shift, fetcher, true)).toEqual({ ...legacy, closedSurvivors: [] });
    expect(await checkPriorCoverage(settings, shift, fetcher)).toEqual({ ...legacy, closed: [], closedSurvivors: ['survivor-4', survivorKey(item)] });
    const night = await openScoutJournal(stateDir, 'night-phase:demo', shift.date);
    try {
      await night.run([activity('prior-coverage', () => ({ result: legacy })), activity('prior-coverage-warning', () => ({ result: 'already warned' }))]);
    } finally { night.close(); }
    const resumed = await openScoutJournal(stateDir, 'night-phase:demo', shift.date);
    try {
      const expected = { excluded: new Set(['survivor-1', 'survivor-2', 'survivor-3', 'survivor-4', survivorKey(item)]), closed: new Set() };
      expect(await priorCoverage(stateDir, settings, shift, resumed, false, fetcher)).toEqual(expected);
      expect(await priorCoverage(stateDir, settings, shift, resumed, false, fetcher)).toEqual(expected);
      expect(fetcher).toHaveBeenCalledTimes(15);
    } finally { resumed.close(); }
    laterShift = true;
    expect(await checkPriorCoverage(settings, { ...shift, date: 'later', start: shift.deadline }, fetcher)).toEqual({
      open: ['survivor-1', 'survivor-4'], merged: ['survivor-2', survivorKey(item)], unknown: ['survivor-3'], closed: [], closedSurvivors: [],
    });
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
}, 30_000);
