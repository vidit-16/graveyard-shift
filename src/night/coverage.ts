import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { journalRecords, type ScoutJournal } from '../journal.js';
import { shipmentReferences } from '../ledger.js';
import { createNightLog } from '../scout/log.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { jsonClient, type Fetch, type PullRequest } from '../shipper/remote.js';
import type { ShipSettings } from '../shipper/settings.js';
import { nightStep, type Shift } from './index.js';

// `closed` contains URLs eligible to retry; legacy snapshots have no closed survivor keys.
export type PriorCoverage = { open: string[]; merged: string[]; unknown: string[]; closed: string[]; closedSurvivors?: string[] };
type Ref = { url: string; survivors: string[] };
type Status = 'open' | 'merged' | 'closed' | 'unknown';

export const shipDestination = (settings: ShipSettings) => settings.mode === 'local' ? 'local' : `github:${settings.repo.toLowerCase()}`;

function checker(settings: ShipSettings, fetcher: Fetch): (url: string) => Promise<Status> {
  if (settings.mode === 'local') return (url) => {
    try { return Promise.resolve(existsSync(fileURLToPath(url)) ? 'open' : 'closed'); }
    catch { return Promise.resolve('unknown'); }
  };
  const { repo, token } = settings;
  const prefix = `https://github.com/${repo.toLowerCase()}/pull/`;
  const request = jsonClient('GitHub', 'https://api.github.com', fetcher, { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, [token]);
  return async (url) => {
    const normalized = url.toLowerCase();
    if (!normalized.startsWith(prefix)) return 'unknown';
    const number = normalized.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(number)) return 'unknown';
    try {
      const info = await request<{ state?: string; merged?: boolean; merged_at?: string | null }>(`/repos/${repo}/pulls/${number}`);
      if (info.merged || info.merged_at) return 'merged';
      return info.state === 'open' || info.state === 'closed' ? info.state : 'unknown';
    } catch { return 'unknown'; }
  };
}

async function incompleteShipments(stateDir: string, settings: ShipSettings, shift: Shift, known: Set<string>): Promise<Ref[]> {
  const rows = (await journalRecords(stateDir, `ship:${settings.target}`)).filter(({ status }) => status === 'succeeded');
  const phases = rows.filter(({ stepId }) => stepId === 'plan');
  const plans = new Map(phases.map(({ epochId, result }) => [epochId, (result as { destination: string }).destination]));
  const combined = new Map(rows.filter(({ stepId }) => stepId.startsWith('combined:')).map(({ epochId, stepId, result }) =>
    [JSON.stringify([epochId, stepId.slice('combined:'.length)]), (result as { claims: Survivor[] }).claims]));
  return rows.filter(({ stepId, epochId, updatedAt }) => stepId.startsWith('pr-opened:') && plans.get(epochId) === shipDestination(settings) &&
    Date.parse(updatedAt) < shift.start).flatMap(({ stepId, epochId, result }) => {
    const { pr } = result as { pr: PullRequest | null };
    if (!pr || known.has(pr.url)) return [];
    const file = stepId.slice('pr-opened:'.length);
    return [{ url: pr.url, survivors: (combined.get(JSON.stringify([epochId, file])) ?? []).map(survivorKey) }];
  });
}

export async function checkPriorCoverage(settings: ShipSettings, shift: Shift, fetcher: Fetch = fetch, retryClosedPRs = false,
  earlierCopies: readonly string[] = []): Promise<PriorCoverage> {
  const refs: Ref[] = [];
  for (const dir of [settings.stateDir, ...earlierCopies]) {
    const prior = shipmentReferences(dir, settings.target, shipDestination(settings));
    refs.push(...prior);
    if (dir === settings.stateDir || existsSync(join(dir, 'journal.sqlite'))) {
      refs.push(...await incompleteShipments(dir, settings, shift, new Set(prior.map(({ url }) => url))));
    }
  }
  const check = checker(settings, fetcher);
  const statuses = new Map<string, Status>();
  const groups = { open: new Set<string>(), merged: new Set<string>(), unknown: new Set<string>(), closed: new Set<string>() };
  const closedSurvivors = new Set<string>();
  for (const { url, survivors } of refs) {
    const state = statuses.get(url) ?? await check(url);
    statuses.set(url, state);
    const group = state === 'closed' ? closedSurvivors : groups[state];
    if (state === 'closed' && (retryClosedPRs || settings.mode === 'local')) groups.closed.add(url);
    else for (const survivor of survivors) group.add(survivor);
  }
  return { open: [...groups.open], merged: [...groups.merged], unknown: [...groups.unknown], closed: [...groups.closed],
    closedSurvivors: [...closedSurvivors] };
}

export async function priorCoverage(cwd: string, settings: ShipSettings, shift: Shift, journal: ScoutJournal, retryClosedPRs: boolean,
  fetcher: Fetch = fetch, earlierCopies: readonly string[] = []) {
  // A current-state-only checkpoint cannot stand in for a snapshot that includes earlier nights.
  const step = earlierCopies.length ? 'prior-coverage-with-earlier-states' : 'prior-coverage-v2';
  const snapshot = await nightStep(journal, step, () => checkPriorCoverage(settings, shift, fetcher, retryClosedPRs, earlierCopies));
  if (snapshot.unknown.length) await nightStep(journal, 'prior-coverage-warning', () => {
    const message = 'Some earlier PR states could not be confirmed; retaining their survivor exclusions.';
    createNightLog(cwd, shift.date, settings.target).write('system', message);
    return message;
  });
  return { excluded: new Set([...snapshot.open, ...snapshot.merged, ...snapshot.unknown, ...(snapshot.closedSurvivors ?? [])]),
    closed: new Set(snapshot.closed) };
}
