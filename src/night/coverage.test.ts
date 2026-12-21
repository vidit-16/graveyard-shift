import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import { openProofLedger, recordShipment } from '../ledger.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import type { GithubSettings } from '../shipper/settings.js';
import { checkPriorCoverage } from './coverage.js';

it('excludes open, merged and unconfirmed prior PRs, but lets a closed unmerged PR be retried', async () => {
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
    const fetcher = vi.fn((input: URL | Request | string) => {
      const id = (input instanceof Request ? input.url : input.toString()).split('/').at(-1);
      if (id === '3') return Promise.resolve(new Response(null, { status: 503 }));
      return Promise.resolve(Response.json({ state: id === '1' || id === '5' ? 'open' : 'closed', merged: id === '2' }));
    });
    const start = Date.now() + 1000;
    const coverage = await checkPriorCoverage(settings, { date: 'night', start, deadline: start + 500, max: null, roundSize: 8 }, fetcher);
    expect(coverage).toEqual({ open: ['survivor-1', survivorKey(item)], merged: ['survivor-2'], unknown: ['survivor-3'], closed: [url + '4'] });
    expect(fetcher).toHaveBeenCalledTimes(5);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
