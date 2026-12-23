import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import { ledgerPath, openProofLedger, recordShipment } from '../ledger.js';
import { prepareEarlierStates } from '../earlier-states.js';
import { collectEvidence } from '../reporter/facts.js';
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

it('excludes closed and unknown PR survivors from two earlier states without touching the sources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gs-earlier-prs-'));
  const [stateDir, older, newer] = ['fresh', 'older', 'newer'].map((dir) => join(root, dir)) as [string, string, string];
  const settings: GithubSettings = { stateDir, target: 'demo', mode: 'github', repo: 'owner/fork', token: 'fake-token', sonarProject: 'demo' };
  const destination = 'github:owner/fork';
  const url = 'https://github.com/owner/fork/pull/';
  const item: Survivor = { file: 'src/add/index.ts', line: 1, column: 1, endLine: 1, endColumn: 2, replacement: 'x', originalLine: 'a', mutatedLine: 'x',
    status: 'Survived', mutatorName: 'EqualityOperator' };
  const shipment = (number: number) => ({ file: item.file, head: `head-${String(number)}`, sha: 'shipped',
    pr: { number, url: url + String(number) }, gate: 'passed' as const, survivors: [`survivor-${String(number)}`], dropped: [] });
  const contents = (dir: string) => readdirSync(dir).sort().map((file) => [file, readFileSync(join(dir, file))]);
  const fetcher = vi.fn((input: URL | Request | string) => {
    const href = input instanceof Request ? input.url : input.toString();
    return Promise.resolve(href.endsWith('/3') ? Response.json({ state: 'unknown' }) : Response.json({ state: 'closed' }));
  });
  let keeper: DatabaseSync | undefined;
  try {
    for (const dir of [stateDir, older, newer]) mkdirSync(dir);
    openProofLedger(older).close?.();
    keeper = new DatabaseSync(ledgerPath(older));
    keeper.exec('PRAGMA journal_mode = WAL; SELECT count(*) FROM omega_promotion_ledger_entries;');
    for (const [dir, numbers] of [[older, [1, 4, 5]], [newer, [3]]] as const) {
      const ledger = openProofLedger(dir);
      try {
        for (const number of numbers) recordShipment(ledger, number === 4 ? 'other' : settings.target,
          number === 5 ? 'github:other/fork' : destination, shipment(number));
      } finally { ledger.close?.(); }
    }
    const ship = await openScoutJournal(newer, 'ship:demo', 'unfinished');
    try {
      await ship.run([activity('plan', () => ({ result: { destination } })),
        activity(`combined:${item.file}`, () => ({ result: { claims: [item] } })),
        activity(`pr-opened:${item.file}`, () => ({ result: { pr: shipment(2).pr } }))]);
    } finally { ship.close(); }
    writeFileSync(join(older, 'not-copied.txt'), 'private');
    const originals = [contents(older), contents(newer)];
    expect(readdirSync(older)).toEqual(expect.arrayContaining(['proof-ledger.sqlite-wal', 'proof-ledger.sqlite-shm']));
    const earlierCopies = await prepareEarlierStates(stateDir, [older, newer]);
    const start = Date.now() + 1000;
    const shift = { date: 'fresh', start, deadline: start + 500, max: null, roundSize: 8 };
    const scan = await openScoutJournal(stateDir, 'scout:demo', 'fresh-sha');
    try { await scan.run([activity('batch:one', () => ({ result: [item] }))]); }
    finally { scan.close(); }
    const journal = await openScoutJournal(stateDir, 'night-phase:demo', shift.date);
    try {
      await journal.run([activity('scout', () => ({ result: { sha: 'fresh-sha', batchIds: ['batch:one'] } }))]);
      expect(await priorCoverage(root, settings, shift, journal, false, fetcher, earlierCopies)).toEqual({
        excluded: new Set(['survivor-1', survivorKey(item), 'survivor-3']), closed: new Set(),
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { journal.close(); }
    expect(await checkPriorCoverage(settings, shift, fetcher, true, earlierCopies)).toEqual({
      open: [], merged: [], unknown: ['survivor-3'], closed: [url + '1', url + '2'], closedSurvivors: [],
    });
    const { counts } = await collectEvidence(stateDir, settings.target, shift);
    expect(counts).toMatchObject({ leftAloneByClosedPR: 1, coveredByPriorPR: 0, prs: 0, judged: 0, approvedTests: 0 });
    expect(readdirSync(earlierCopies[0] ?? '')).not.toContain('not-copied.txt');
    expect([contents(older), contents(newer)]).toEqual(originals);
  } finally { keeper?.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
