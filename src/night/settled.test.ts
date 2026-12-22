import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runHunt } from '../hunt/index.js';
import { openScoutJournal } from '../journal.js';
import { bugVerdicts } from '../reviewer/bug.js';
import { shortHash } from '../scout/batches.js';
import { nightLabel } from '../scout/log.js';
import { gitRunner } from '../scout/setup.js';
import { summarizeSurvivors, survivorKey } from '../scout/survivors.js';
import { fixtureRunner, git, mutant } from '../shipper/fixture.test-support.js';
import type { Job } from './index.js';
import { parseNightSettings, type NightSettings } from './settings.js';
import { settledStep, settledSurvivors } from './settled.js';

let root: string;
let older: string;
let latest: string;
let settings: NightSettings;
let job: Job;
let before: string;
let after: string;
const target = 'fixture';
const changedFile = 'src/changed file.ts';
const summary = (dir: string, sha: string, survivors: ReturnType<typeof summarizeSurvivors>) => {
  writeFileSync(join(dir, 'survivors.json'), JSON.stringify({ target, sha, survivors }));
};
const outcomes = (dir: string, rows: { key: string; verdict: string; sha?: string; target?: string }[]) => {
  writeFileSync(join(dir, 'outcomes.jsonl'), `broken JSON\nnull\n${rows.map((row) => JSON.stringify({ target, sha: before, ...row })).join('\n')}\n`);
};
const journal = () => openScoutJournal(settings.stateDir, `night-phase:${target}`, job.shift.date);
async function check(excluded = new Set<string>()) {
  const child = await journal();
  try { return await settledSurvivors(root, settings, child, job, after, excluded, gitRunner(fixtureRunner())); }
  finally { child.close(); }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gs-settled-'));
  const stateDir = join(root, 'state');
  older = join(root, 'older');
  latest = join(root, 'latest');
  const clone = join(stateDir, 'work', target, 'scout');
  for (const dir of [older, latest, clone, join(root, 'targets')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'targets', `${target}.json`), JSON.stringify({ repo: clone, packageDir: 'pkgs/core', mutate: [], install: 'setup', addStryker: 'setup' }));
  settings = parseNightSettings({ GS_TARGET: target, GS_STATE_DIR: stateDir, GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'w',
    GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'r' }, root);
  job = { phase: 'hunt', id: 'hunt:1', limit: 10, earlierCopies: [older, latest],
    shift: { date: '2026-07-11', start: 0, deadline: 60_000, roundSize: 10, max: null } };
  await git(['init', '--quiet'], clone);
  const commit = async (message: string) => {
    await git(['add', '--', '.'], clone);
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', message], clone);
    return (await git(['rev-parse', 'HEAD'], clone)).trim();
  };
  for (const file of [mutant(1).file, changedFile]) {
    const path = join(clone, 'pkgs/core', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'a + b\n'.repeat(24));
  }
  before = await commit('Before');
  writeFileSync(join(clone, 'pkgs/core', changedFile), 'a + b\n'.repeat(24) + '// Source changed\n');
  after = await commit('After');
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

it('skips exactly the settled verdicts, supports old keys, and uses the last target outcome with the snapshot SHA', async () => {
  const settled = ['equivalent', 'unrealistic', ...bugVerdicts, 'possible-bug', 'disputed', 'rejected-by-reviewer'];
  const verdicts = [...settled, 'stubborn', 'not-reproduced', 'unreviewed', 'approved', 'covered', 'future-verdict'];
  const items = summarizeSurvivors(Array.from({ length: verdicts.length + 4 }, (_, index) => mutant(index + 1)));
  const [first, second, lastWins, wrongSha, newerSha] = [items[0], items[1], ...items.slice(-4, -1)];
  if (!first || !second || !lastWins || !wrongSha || !newerSha) throw new Error('Missing candidates');
  const legacy = `${first.file}:${String(first.line)}:${String(first.column)}:${first.mutatorName}:${shortHash(first.replacement)}`;
  summary(settings.stateDir, after, items);
  summary(latest, before, [{ ...first, key: legacy }, ...items.slice(1)]);
  outcomes(latest, [
    ...items.slice(0, verdicts.length).map(({ key }, index) => ({ key: index === 0 ? legacy : key, verdict: verdicts[index] ?? '' })),
    { key: second.key, verdict: 'stubborn', target: 'other' },
    { key: lastWins.key, verdict: 'equivalent' }, { key: lastWins.key, verdict: 'unreviewed' },
    { key: wrongSha.key, verdict: 'equivalent', sha: after },
    { key: newerSha.key, verdict: 'equivalent' }, { key: newerSha.key, verdict: 'equivalent', sha: after },
  ]);
  expect(await check()).toEqual({ skipped: items.slice(0, settled.length).map(({ key }, index) => ({ key, verdict: settled[index] })), changed: [] });
}, 30_000);

it('checks the whole source blob and all mutation coordinates, and reuses the checkpoint after a restart', async () => {
  const unchanged = mutant(1);
  const changed = { ...mutant(2), file: changedFile };
  const original = [unchanged, changed, mutant(3), mutant(4), mutant(5)];
  const current = [unchanged, changed, { ...mutant(3), replacement: '*' }, { ...mutant(4), column: 2, endColumn: 3 }, { ...mutant(5), endColumn: 3 }];
  summary(latest, before, summarizeSurvivors(original));
  summary(settings.stateDir, after, summarizeSurvivors(current));
  outcomes(latest, original.map((item) => ({ key: survivorKey(item), verdict: 'equivalent' })));
  const expected = { skipped: [{ key: survivorKey(unchanged), verdict: 'equivalent' }], changed: [survivorKey(changed)] };
  expect(await check()).toEqual(expected);
  rmSync(latest, { recursive: true });
  expect(await check()).toEqual(expected);
  const log = readFileSync(join(root, 'runs', `night-${nightLabel(job.shift.date, target)}.log`), 'utf8');
  expect(log.match(/system +1 survivor skipped: settled by the earlier night \(1 equivalent\)/g)).toHaveLength(1);
  expect(log.match(/system +1 settled survivor judged again: its source file changed/g)).toHaveLength(1);
}, 30_000);

it('treats an unavailable earlier commit as changed and omits PR exclusions from the log', async () => {
  const items = summarizeSurvivors([mutant(1), mutant(2)]);
  const keys = items.map(({ key }) => key);
  const missing = 'f'.repeat(40);
  summary(settings.stateDir, after, items);
  summary(latest, missing, items);
  outcomes(latest, keys.map((key) => ({ key, verdict: 'equivalent', sha: missing })));
  expect(await check(new Set(keys.slice(0, 1)))).toEqual({ skipped: [], changed: keys });
  const log = readFileSync(join(root, 'runs', `night-${nightLabel(job.shift.date, target)}.log`), 'utf8');
  expect(log).toContain('0 survivors skipped: settled by the earlier night');
  expect(log).toContain('1 settled survivor judged again: its source file changed');
}, 30_000);

it('does nothing without copies and never falls back from an unfinished latest night', async () => {
  const items = summarizeSurvivors([mutant(1)]);
  const copies = job.earlierCopies;
  job.earlierCopies = [];
  expect(await check()).toBeUndefined();
  const child = await journal();
  try { expect(await child.completedResult(settledStep)).toBeUndefined(); }
  finally { child.close(); }
  job.earlierCopies = copies ?? [];
  summary(settings.stateDir, after, items);
  summary(older, before, items);
  outcomes(older, items.map(({ key }) => ({ key, verdict: 'equivalent' })));
  summary(latest, before, items);
  outcomes(latest, []);
  expect(await check()).toEqual({ skipped: [], changed: [] });
}, 30_000);

it('keeps a settled survivor out of the real Hunt admission and unfinished queues', async () => {
  const items = [mutant(1), mutant(2)];
  const [skipped, waiting] = items.map(survivorKey);
  summary(settings.stateDir, after, summarizeSurvivors(items));
  summary(latest, before, summarizeSurvivors(items));
  outcomes(latest, [{ key: skipped ?? '', verdict: 'equivalent' }]);
  const result = await check();
  mkdirSync(join(root, 'templates'));
  for (const file of ['writer-prompt.md', 'reviewer-prompt.md', 'stryker.gs.mjs.template', 'vitest.stryker.config.ts.template']) {
    copyFileSync(join('templates', file), join(root, 'templates', file));
  }
  const admit = vi.fn(() => Promise.resolve(false));
  const report = vi.fn();
  expect(await runHunt(root, settings.hunt, job.limit, fixtureRunner(), report,
    { sha: after, excluded: new Set(result?.skipped.map(({ key }) => key)), admit })).toEqual([]);
  expect(admit).toHaveBeenCalledExactlyOnceWith(waiting);
  expect(report).toHaveBeenCalledExactlyOnceWith([{ key: waiting }]);
}, 30_000);
