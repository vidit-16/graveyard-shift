import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadCandidates } from '../hunt/index.js';
import { huntIdentity, publishOutcome, type Outcome } from '../hunt/results.js';
import { activity, openScoutJournal } from '../journal.js';
import { openProofLedger, recordVerdict } from '../ledger.js';
import type { Facts } from '../reporter/facts.js';
import { git } from '../shipper/fixture.test-support.js';
import { previewShip } from '../shipper/preview.js';
import { launchHunt, main, runDemo } from './main.js';
import { demoCommands, scoutLabel } from './scanner.js';
import { name, paths, prepare, type Paths } from './workspace.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const recordings = join(root, 'demo', 'recordings');
const patch = `diff --git a/src/labels/test.ts b/src/labels/test.ts
--- a/src/labels/test.ts
+++ b/src/labels/test.ts
@@ -4,3 +4,7 @@
 it('uses the plural for several items', () => {
   expect(itemLabel(3)).toBe('items');
 });
+
+it('uses the singular for one item', () => {
+  expect(itemLabel(1)).toBe('item');
+});
`;
const title = 'uses the singular for one item';
const preview = 'PR preview (not opened): Add tests for labels; patch saved at pr-previews/labels-index.ts.patch';
let p: Paths;
beforeEach(() => {
  p = paths(root, mkdtempSync(join(tmpdir(), 'gs-demo-flow-')));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(p.work, { recursive: true, force: true, maxRetries: 5 });
});

function fakeSteps() {
  const events: string[] = [];
  const pause = vi.fn((message: string) => { events.push(message); return Promise.resolve(); });
  const close = vi.fn<() => Promise<void>>();
  const commands: typeof demoCommands = (...args) => {
    const runner = demoCommands(...args);
    close.mockImplementation(() => { events.push('cleanup'); return runner.close(); });
    return { ...runner, close };
  };
  return { events, pause, close, commands };
}

it('only stops Hunt at a valid checkpoint and requires a clean exit after resuming', async () => {
  vi.useFakeTimers();
  const date = '2026-01-02';
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
  const spawnWorker = vi.fn(() => child as unknown as ChildProcess);
  const interrupted = launchHunt(p, recordings, date, true, spawnWorker);
  expect(spawnWorker).toHaveBeenCalledWith(process.execPath, [expect.any(String), 'interrupt', p.root, p.work, recordings, date],
    { cwd: p.project, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  for (const message of ['1', 0, 1.5]) child.emit('message', message);
  expect(child.kill).not.toHaveBeenCalled();
  child.emit('message', 1);
  child.emit('message', 2);
  child.emit('close', null, 'SIGKILL');
  await expect(interrupted).resolves.toBeUndefined();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(readFileSync(join(p.project, 'runs', `night-${date}-${name}.log`), 'utf8')).toContain('finished and journaled 1 survivor');

  const resumed = launchHunt(p, recordings, date, false, spawnWorker);
  child.emit('message', 3);
  child.emit('close', 0, null);
  await expect(resumed).resolves.toBeUndefined();
  expect(child.kill).toHaveBeenCalledOnce();

  const failed = launchHunt(p, recordings, date, false, spawnWorker);
  child.emit('close', 1, null);
  await expect(failed).rejects.toThrow('did not finish after restarting');
  expect(vi.getTimerCount()).toBe(0);
});

it('reports invalid CLI usage without changing process exit state', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const previous = process.exitCode;
  expect(await main([])).toBe(1);
  expect(stderr).toHaveBeenCalledExactlyOnceWith('Start the demo with npm run demo.');
  expect(process.exitCode).toBe(previous);
});

it('stops, resumes in the same workspace, previews the exact approved patch, and finishes the report', async () => {
  const { events, pause, close, commands } = fakeSteps();
  const setup = (workspace: Paths) => prepare(workspace, (args, cwd) => git(args, cwd));
  let day = '';
  let approvedKey = '';
  const checkpoint = join(p.stateDir, 'recorded-replies.log');
  const logFile = () => join(p.project, 'runs', `night-${day}-${name}.log`);
  const launchHunt = vi.fn(async (workspace: Paths, source: string, date: string, interrupt: boolean) => {
    expect(workspace).toBe(p);
    expect(source).toBe(recordings);
    if (interrupt) {
      day = date;
      events.push('stop');
      expect(existsSync(checkpoint)).toBe(false);
      writeFileSync(checkpoint, 'writer: recorded checkpoint\n');
    } else {
      events.push('resume');
      expect(date).toBe(day);
      expect(readFileSync(checkpoint, 'utf8')).toBe('writer: recorded checkpoint\n');
      expect(readFileSync(logFile(), 'utf8')).toContain('night restarted at');
      const { sha, survivors } = loadCandidates(p.stateDir, name);
      const item = survivors.find(({ file }) => file === 'src/labels/index.ts');
      if (!sha || !item) throw new Error('Missing scanned label mutant.');
      approvedKey = item.key;
      const review = { decision: 'approve', reason: 'Checks the singular.', model: 'fixture-reviewer', promptHash: 'review', calls: [] } as const;
      const outcome: Outcome = { key: item.key, target: name, sha, promptHash: 'fixture', verdict: 'approved', review: { ...review, calls: [] },
        attempts: [{ number: 1, writer: { answer: title, tokens: null, subscription_covered_usd_micros: null }, writerModel: 'fixture-writer',
          review: { ...review, calls: [] }, patchSha256: createHash('sha256').update(patch).digest('hex'),
          verification: { verdict: 'accepted', failedCheck: null, evidence: 'Killed.', addedTests: 1, killed: [item.key, 'not-in-the-scan'] } }] };
      const journal = await openScoutJournal(p.stateDir, `hunt:${name}`, sha);
      try {
        const result = await journal.run([activity(huntIdentity(outcome.key, outcome.promptHash), () => ({ result: outcome }))]);
        expect(result.status).toBe('succeeded');
      } finally { journal.close(); }
      const ledger = openProofLedger(p.stateDir);
      try { recordVerdict(ledger, outcome, patch, { profile: 'fixture', model: 'fixture-writer' }, { profile: 'fixture', model: review.model }); }
      finally { ledger.close?.(); }
      publishOutcome(p.stateDir, outcome, patch);
    }
  });

  await runDemo(p, recordings, { pause, launchHunt, demoCommands: commands, prepare: setup });
  expect(events).toEqual([expect.stringMatching(/^Scout found \d+ survivors\. Hunt is next\.$/), 'stop',
    'Restarting Hunt in the same state folder.', 'resume', 'cleanup']);
  expect(close).toHaveBeenCalledOnce();
  const report = join(p.project, 'runs', `report-${day}-${name}`);
  const facts = JSON.parse(readFileSync(`${report}.json`, 'utf8')) as Facts;
  expect(facts.demo).toMatchObject({ scout: scoutLabel, previews: [preview], replies: ['writer: recorded checkpoint'], killedKeys: [approvedKey],
    approvals: [{ preview: 'pr-previews/labels-index.ts.patch', titles: [title], holes: [{ key: approvedKey, functionName: 'itemLabel', testTitle: title }] }] });
  expect(facts.counts).toMatchObject({ prs: 0, approvedTests: 1 });
  expect(readFileSync(`${report}.html`, 'utf8')).toContain('Preview only, no PR opened');
  expect(readFileSync(join(p.stateDir, 'pr-previews', 'labels-index.ts.patch'), 'utf8')).toBe(patch);
  expect(existsSync(join(p.stateDir, 'remote'))).toBe(false);
  expect(console.log).toHaveBeenCalledWith(`Shipper: ${preview}`);
  await expect(previewShip(p.project, { mode: 'local', stateDir: p.stateDir, target: name }, day)).resolves.toEqual([preview]);
  expect(readFileSync(logFile(), 'utf8')).toContain(preview);
});

it('records a local preview with no approved patches without writing a patch or opening a PR', async () => {
  mkdirSync(p.stateDir);
  const date = '2026-01-02';
  writeFileSync(join(p.stateDir, 'survivors.json'), JSON.stringify({ sha: 'a'.repeat(40), survivors: [] }));
  await expect(previewShip(p.project, { mode: 'local', stateDir: p.stateDir, target: name }, date)).resolves.toEqual([]);
  expect(readFileSync(join(p.project, 'runs', `night-${date}-${name}.log`), 'utf8')).toContain('No approved patch to preview; no PR was opened.');
  expect(existsSync(join(p.stateDir, 'pr-previews', 'labels-index.ts.patch'))).toBe(false);
  expect(existsSync(join(p.stateDir, 'remote'))).toBe(false);
});

it('cleans up and never resumes or previews after a failed checkpoint', async () => {
  const { events, pause, close, commands } = fakeSteps();
  const setup = (workspace: Paths) => prepare(workspace, (args, cwd) => git(args, cwd));
  const launchHunt = vi.fn().mockRejectedValue(new Error('Hunt checkpoint failed.'));
  await expect(runDemo(p, recordings, { pause, launchHunt, demoCommands: commands, prepare: setup })).rejects.toThrow('Hunt checkpoint failed.');
  expect(launchHunt).toHaveBeenCalledExactlyOnceWith(p, recordings, expect.any(String), true);
  expect(pause).toHaveBeenCalledOnce();
  expect(events.at(-1)).toBe('cleanup');
  expect(close).toHaveBeenCalledOnce();
  expect(existsSync(join(p.stateDir, 'pr-previews'))).toBe(false);
  expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Demo report:'));
});
