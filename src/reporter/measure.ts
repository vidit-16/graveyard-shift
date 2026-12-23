import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { journalRecords, openScoutJournal } from '../journal.js';
import { makeBatches } from '../scout/batches.js';
import { resetPackage } from '../scout/git.js';
import { waitForLock } from '../scout/lock.js';
import { commandLockPath, type Runner } from '../scout/runner.js';
import { checkoutActivities, gitRunner, hasCheckout, runStryker } from '../scout/setup.js';
import { survivorKey, type MutationReport } from '../scout/survivors.js';
import { applyEdits, patchEdits } from '../shipper/edits.js';
import { testFileFor } from '../writer/index.js';
import { activity } from '../journal.js';
import type { NightSettings } from '../night/settings.js';
import type { Shipment } from './facts.js';

const known = new Set(['Killed', 'Timeout', 'Survived', 'NoCoverage']);
type Mutant = { identity: string; status: string };
export type Score = { detected: number; total: number; percent: number | null };
export type Measurement = { files: string[]; before: Score | null; after: Score | null; error: string | null };

function reportFiles(path: string) {
  const { files } = JSON.parse(readFileSync(path, 'utf8')) as MutationReport;
  return Object.entries(files).map(([file, { mutants }]) => [file.replaceAll('\\', '/'), mutants.map(({ location, mutatorName, replacement, status }) => ({
    identity: JSON.stringify([location.start.line, location.start.column, location.end.line, location.end.column, mutatorName, replacement]), status,
  }))] as const);
}

function score(mutants: Mutant[]): Score {
  const total = mutants.filter(({ status }) => known.has(status)).length;
  const detected = mutants.filter(({ status }) => status === 'Killed' || status === 'Timeout').length;
  return { detected, total, percent: total ? Math.round(detected / total * 10_000) / 100 : null };
}

/** Project the scanned score using only previously undetected mutants the verifier confirmed killed. */
export function projectDemoScore({ files }: MutationReport, killedKeys: string[]): Measurement {
  const killed = new Set(killedKeys);
  const before: Mutant[] = [];
  const after: Mutant[] = [];
  for (const [file, { mutants }] of Object.entries(files)) {
    for (const { location: { start, end }, mutatorName, replacement, status } of mutants) {
      const identity = survivorKey({ file, line: start.line, column: start.column, endLine: end.line, endColumn: end.column, mutatorName, replacement });
      before.push({ identity, status });
      after.push({ identity, status: (status === 'Survived' || status === 'NoCoverage') && killed.has(identity) ? 'Killed' : status });
    }
  }
  return { files: Object.keys(files), before: score(before), after: score(after), error: null };
}

function comparable(before: Mutant[], after: Mutant[]) {
  const keys = (list: Mutant[]) => list.map(({ identity, status }) => `${known.has(status) ? 'scored' : status}:${identity}`).sort((a, b) => a.localeCompare(b));
  return JSON.stringify(keys(before)) === JSON.stringify(keys(after));
}

export function compareReports(files: string[], before: Map<string, Mutant[]>, after?: Map<string, Mutant[]>): Measurement {
  const original = files.flatMap((file) => before.get(file) ?? []);
  const result: Measurement = { files, before: files.length && files.every((file) => before.has(file)) ? score(original) : null, after: null, error: null };
  if (!after) return result;
  if (!result.before || !files.every((file) => after.has(file) && comparable(before.get(file) ?? [], after.get(file) ?? []))) {
    return { ...result, error: 'The before and after reports do not cover the same scored mutants.' };
  }
  return { ...result, after: score(files.flatMap((file) => after.get(file) ?? [])) };
}

async function baseline(stateDir: string, name: string, sha: string, batchIds: string[]) {
  const batches = await journalRecords(stateDir, `scout:${name}`, sha);
  return new Map(batches.filter(({ status, stepId }) => status === 'succeeded' && batchIds.includes(stepId))
    .flatMap(({ stepId }) => reportFiles(join(stateDir, 'reports', name, sha, `${stepId.replaceAll(':', '-')}.json`))));
}

async function applyShipments(runner: Runner, settings: NightSettings, worktree: string, sha: string, shipments: Shipment[]) {
  const git = gitRunner(runner);
  const source = join(settings.stateDir, 'work', settings.name, 'shipper');
  const edits = new Map<string, { original: string; patches: string[] }>();
  for (const item of shipments) {
    if (!item.sha || item.base !== sha) throw new Error('A shipped PR has no measured commit or was based on another checkout.');
    const path = posix.join(settings.target.packageDir.replaceAll('\\', '/'), testFileFor(item.file));
    const patch = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', sha, item.sha, '--', path], source, true);
    const entry = edits.get(path) ?? { original: await git(['show', `${sha}:${path}`], worktree, true), patches: [] };
    entry.patches.push(patch);
    edits.set(path, entry);
  }
  for (const [path, { original, patches }] of edits) {
    const base = original.split(/\r?\n/);
    const trailing = original.endsWith('\n');
    if (trailing) base.pop();
    const merged = applyEdits(base, patches.flatMap((patch) => patchEdits(base, path, patch)));
    writeFileSync(join(worktree, path), merged.join('\n') + (trailing ? '\n' : ''));
  }
}

async function rescan(cwd: string, settings: NightSettings, runner: Runner, date: string, sha: string, files: string[], shipments: Shipment[]) {
  const git = gitRunner(runner);
  (await waitForLock(commandLockPath(settings.stateDir)))();
  const worktree = join(settings.stateDir, 'work', settings.name, 'reporter');
  const packageDir = join(worktree, settings.target.packageDir);
  const local = { ...settings.target, repo: join(settings.stateDir, 'work', settings.name, 'scout') };
  await git(['-C', local.repo, 'cat-file', '-e', `${sha}^{commit}`], cwd);
  if (hasCheckout(worktree)) await resetPackage(git, worktree, packageDir, true);
  const setup = await openScoutJournal(settings.stateDir, `measurement:${settings.name}`, `${date}:${sha}`);
  try {
    const result = await setup.run(checkoutActivities(cwd, worktree, packageDir, local, sha, git, runner, activity));
    if (result.status !== 'succeeded') throw new Error(result.steps.at(-1)?.error ?? 'Measurement checkout setup failed.');
    await git(['restore', '--source=HEAD', '--staged', '--worktree', '--', 'src'], packageDir);
    await applyShipments(runner, settings, worktree, sha, shipments);
    const results = new Map<string, Mutant[]>();
    const reports = join(settings.stateDir, 'measurement', settings.name, date);
    mkdirSync(reports, { recursive: true });
    for (const batch of makeBatches(files)) {
      const path = join(reports, `${batch.id.replaceAll(':', '-')}.json`);
      const [finished] = (await setup.run([activity(`measure:${batch.id}`, async () => {
        rmSync(path, { force: true });
        await runStryker(runner, packageDir, batch.files.join(','), path);
        return { result: null };
      })])).steps;
      if (finished?.status !== 'succeeded') throw new Error(finished?.error ?? 'Mutation rerun failed.');
      for (const [file, mutants] of reportFiles(path)) results.set(file, mutants);
    }
    return results;
  } finally { setup.close(); }
}

export async function measure(cwd: string, settings: NightSettings, runner: Runner, date: string, sha: string | null, batchIds: string[], shipments: Shipment[]): Promise<Measurement> {
  let result: Measurement = { files: [], before: null, after: null, error: null };
  try {
    if (!sha) throw new Error('Scout did not finish a scan for this shift.');
    const before = await baseline(settings.stateDir, settings.name, sha, batchIds);
    const files = [...new Set(shipments.length ? shipments.map(({ file }) => file) : before.keys())].sort((a, b) => a.localeCompare(b));
    result = compareReports(files, before);
    if (!shipments.length) return { ...result, error: 'No tests shipped; no post-shipment measurement.' };
    return compareReports(files, before, await rescan(cwd, settings, runner, date, sha, files, shipments));
  } catch (error) { return { ...result, error: error instanceof Error ? error.message : String(error) }; }
}
