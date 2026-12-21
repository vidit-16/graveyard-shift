import { afterEach, expect, it, vi } from 'vitest';
import { main } from './cli.js';
import { ShipTempFailure, type ShipResult } from './index.js';

const { runShip, load } = vi.hoisted(() => ({ runShip: vi.fn(), load: vi.fn() }));
vi.mock('./index.js', async (actual) => ({ ...await actual<typeof import('./index.js')>(), runShip }));
vi.mock('./settings.js', async (actual) => ({ ...await actual<typeof import('./settings.js')>(), loadShipSettings: load }));

afterEach(() => { vi.restoreAllMocks(); runShip.mockReset(); load.mockReset(); });

const shipment: ShipResult = { file: 'src/add/index.ts', sha: null, head: 'night', pr: null, gate: 'not-run', survivors: [], dropped: [] };

it('prints the PR, dropped tests, and local errors without pretending an empty batch shipped', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  runShip.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...shipment, pr: { number: 2, url: 'https://example.test/pull/2' }, gate: 'passed' }])
    .mockResolvedValueOnce([shipment, { ...shipment, error: 'Push failed', dropped: [{ key: 'candidate', reason: 'Tests failed' }] }]);
  expect(await main('fixture-dir')).toBe(0);
  expect(load).toHaveBeenCalledWith('.env', 'fixture-dir');
  expect(log).toHaveBeenCalledWith('No new approved tests to ship.');
  expect(await main()).toBe(0);
  expect(log).toHaveBeenCalledWith('add: https://example.test/pull/2 (SonarQube: passed).');
  expect(await main()).toBe(1);
  expect(log).toHaveBeenCalledWith('add: No patch shipped. (SonarQube: not-run).');
  expect(log).toHaveBeenCalledWith('add: Push failed (SonarQube: not-run).');
  expect(log).toHaveBeenCalledWith('  Dropped candidate: Tests failed');
});

it('exits temporarily after a partial shipment and reports setup failures separately', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const temporary = new ShipTempFailure([shipment], ['Temporary upstream issue']);
  runShip.mockRejectedValueOnce(temporary).mockRejectedValueOnce('Unexpected setup error');
  expect(await main()).toBe(75);
  expect(log).toHaveBeenCalledWith('add: No patch shipped. (SonarQube: not-run).');
  expect(err).toHaveBeenCalledWith(temporary.message);
  expect(await main()).toBe(1);
  expect(err).toHaveBeenCalledWith('Unexpected setup error');
});
