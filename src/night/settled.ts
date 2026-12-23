import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { loadCandidates } from '../hunt/candidates.js';
import type { ScoutJournal } from '../journal.js';
import { bugVerdicts } from '../reviewer/bug.js';
import type { Git } from '../scout/git.js';
import { counted, createNightLog } from '../scout/log.js';
import { commitPattern, gitRunner } from '../scout/setup.js';
import { createRunner } from '../scout/runner.js';
import { survivorKey } from '../scout/survivors.js';
import { nightStep, type Job } from './index.js';
import type { NightSettings } from './settings.js';

export const settledStep = 'settled-survivors-v1';
const verdicts = ['equivalent', 'unrealistic', ...bugVerdicts, 'possible-bug', 'disputed', 'rejected-by-reviewer'] as const;
type Verdict = typeof verdicts[number];
type Entry = { key: string; verdict: Verdict };
export type SettledSurvivors = { skipped: Entry[]; changed: string[] };
const labels: Record<Verdict, string> = {
  equivalent: 'equivalent', unrealistic: 'unrealistic', bug: 'possible bug', 'possible-bug': 'possible bug',
  'known-upstream': 'known bug reported upstream', 'not-a-bug': 'not a bug', 'needs-maintainer': 'needs a maintainer',
  disputed: 'disputed', 'rejected-by-reviewer': 'rejected by reviewer',
};

export function settledBreakdown(entries: readonly Entry[]) {
  const counts: Partial<Record<Verdict, number>> = {};
  for (const { verdict } of entries) counts[verdict] = (counts[verdict] ?? 0) + 1;
  return counts;
}

export function settledDetail(counts: ReturnType<typeof settledBreakdown>) {
  const grouped = new Map<string, number>();
  for (const verdict of verdicts) {
    const count = counts[verdict];
    const label = labels[verdict];
    if (count) grouped.set(label, (grouped.get(label) ?? 0) + count);
  }
  const parts = [...grouped].sort((a, b) => b[1] - a[1]).map(([label, count]) => `${String(count)} ${label}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

async function sameBlob(git: Git, clone: string, path: string, earlier: string, current: string) {
  const blob = async (sha: string) => (await git(['rev-parse', '--verify', '--end-of-options', `${sha}:${path}`], clone)).trim();
  try {
    const before = await blob(earlier);
    return commitPattern.test(before) && before === await blob(current) && (await git(['cat-file', '-t', before], clone)).trim() === 'blob';
  } catch { return false; }
}

async function collectSettled(settings: NightSettings, sha: string, copy: string, git: Git): Promise<SettledSurvivors> {
  const { stateDir, name, target } = settings;
  const snapshot: SettledSurvivors = { skipped: [], changed: [] };
  const path = join(copy, 'outcomes.jsonl');
  if (!statSync(path, { throwIfNoEntry: false })?.isFile() ||
      !statSync(join(copy, 'survivors.json'), { throwIfNoEntry: false })?.isFile()) return snapshot;
  const earlier = loadCandidates(copy);
  if (!earlier.sha || (earlier.target !== undefined && earlier.target !== name)) return snapshot;
  const current = loadCandidates(stateDir, name);
  if (current.sha !== sha) throw new Error('The Scout summary no longer matches this night’s pinned commit.');
  const byKey = new Map(earlier.survivors.flatMap((item) => [[item.key, item] as const, [survivorKey(item), item] as const]));
  const last = new Map<string, { sha?: unknown; verdict?: unknown }>();
  for (const line of readFileSync(path, 'utf8').trimEnd().split('\n')) {
    let outcome: { key?: unknown; target?: unknown; sha?: unknown; verdict?: unknown } | null;
    try { outcome = JSON.parse(line) as typeof outcome; } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (outcome?.target !== name || typeof outcome.key !== 'string') continue;
    const item = byKey.get(outcome.key);
    if (item) last.set(survivorKey(item), outcome);
  }
  const clone = join(stateDir, 'work', name, 'scout');
  const files = new Map<string, boolean>();
  const seen = new Set<string>();
  for (const item of current.survivors) {
    const key = survivorKey(item);
    if (seen.has(key)) continue;
    const outcome = last.get(key);
    const verdict = verdicts.find((value) => value === outcome?.verdict);
    // The key checks the coordinates and mutator; check the full replacement, not just its short hash.
    if (!verdict || outcome?.sha !== earlier.sha || byKey.get(key)?.replacement !== item.replacement) continue;
    seen.add(key);
    if (!files.has(item.file)) {
      const file = posix.join(target.packageDir.replaceAll('\\', '/'), item.file);
      files.set(item.file, await sameBlob(git, clone, file, earlier.sha, sha));
    }
    if (files.get(item.file)) snapshot.skipped.push({ key, verdict });
    else snapshot.changed.push(key);
  }
  return snapshot;
}

export async function settledSurvivors(cwd: string, settings: NightSettings, journal: ScoutJournal, job: Job, sha: string,
  excluded: ReadonlySet<string>, git?: Git) {
  const copy = job.earlierCopies?.at(-1);
  if (copy === undefined) return;
  return nightStep(journal, settledStep, async () => {
    const snapshot = await collectSettled(settings, sha, copy, git ?? gitRunner(createRunner(settings.stateDir)));
    const skipped = snapshot.skipped.filter(({ key }) => !excluded.has(key));
    const changed = snapshot.changed.filter((key) => !excluded.has(key)).length;
    const log = createNightLog(cwd, job.shift.date, settings.name);
    log.write('system', `${counted(skipped.length, 'survivor')} skipped: settled by the earlier night${settledDetail(settledBreakdown(skipped))}`);
    if (changed) log.write('system', `${counted(changed, 'settled survivor')} judged again: ${changed === 1 ? 'its' : 'their'} source file changed`);
    return snapshot;
  });
}
