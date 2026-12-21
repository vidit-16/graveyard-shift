import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyLedger } from '../ledger.js';
import type { CaptureRunner } from '../scout/runner.js';
import { callTirion } from '../tirion.js';
import { loadReplies, missingRecordings, recordCapture, recordedModels, replayBin, replayCapture, replyLabel, type Replies } from './replies.js';
import { loadScan, sampleSource, scoutLabel } from './scanner.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const modules = join(root, 'node_modules');
const run = promisify(execFile);
const launcher = join(root, 'demo', 'launch.js');
const at = '2026-01-02T03:04:05.000Z';
const writer = { profile: 'example-writer', model: 'test-writer' };
const reviewer = { profile: 'example-reviewer', model: 'test-reviewer' };
const patch = `diff --git a/src/strings/test.ts b/src/strings/test.ts
--- a/src/strings/test.ts
+++ b/src/strings/test.ts
@@ -12,3 +12,7 @@ it('adds a missing prefix', () => {
 it('flattens and trims whitespace', () => {
   expect(compactWhitespace('  two\\n\\twords ')).toBe('two words');
 });
+
+it('leaves an existing prefix alone', () => {
+  expect(ensurePrefix('re-draft', 're-')).toBe('re-draft');
+});
`;
const reply = { at, tokens: { input_tokens: 123, output_tokens: 9 }, subscription_covered_usd_micros: null };
const fixture: Replies = { version: 1, calls: [
  { ...reply, ...writer, role: 'writer', answer: 'Leaves the existing prefix alone.', patch },
  { ...reply, ...reviewer, role: 'reviewer', answer: '{"decision":"approve","reason":"Checks that an existing prefix is not doubled."}' },
] };

let work: string;
beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'gs-demo-test-')); });
afterEach(() => { rmSync(work, { recursive: true, force: true, maxRetries: 5 }); });

function saveScan(dir: string) {
  const source = readFileSync(join(root, 'demo', 'sample-lib', sampleSource), 'utf8').replaceAll('\r\n', '\n');
  const token = 'text.startsWith(prefix)';
  const lines = source.split('\n');
  const number = lines.findIndex((line) => line.includes(token));
  const column = (lines[number]?.indexOf(token) ?? -1) + 1;
  const location = { start: { line: number + 1, column }, end: { line: number + 1, column: column + token.length } };
  writeFileSync(join(dir, 'scout.json'), JSON.stringify({ files: { [sampleSource]: { source, mutants: [
    { location, mutatorName: 'ConditionalExpression', replacement: 'false', status: 'Survived' },
  ] } } }));
}

it('loads and labels recordings and refuses missing or stale recordings', () => {
  const file = join(work, 'replies.json');
  expect(() => loadReplies(file)).toThrow(missingRecordings);
  writeFileSync(file, JSON.stringify(fixture));
  expect(loadReplies(file)).toEqual(fixture);
  expect(recordedModels(fixture)).toEqual({ writer, reviewer });
  expect(replyLabel({ ...writer, at })).toBe('recorded reply from test-writer on 2026-01-02');
  writeFileSync(file, JSON.stringify({ ...fixture, calls: [...fixture.calls, { ...fixture.calls[0], profile: 'other' }] }));
  expect(() => loadReplies(file)).toThrow('Demo reply recordings are invalid');
  saveScan(work);
  const scan = join(work, 'scout.json');
  const library = join(root, 'demo', 'sample-lib');
  expect(loadScan(scan, library).survivors[0]?.replacement).toBe('false');
  writeFileSync(scan, '{}');
  expect(() => loadScan(scan, library)).toThrow('Demo Scout recording does not match the sample library');
});

it('gates replay and sends replay and ordinary replies through callTirion', async () => {
  const realCapture = vi.fn<CaptureRunner['capture']>().mockResolvedValue({
    code: 0, signal: null, stderr: '', stdout: '{"outcome":{"status":"completed"},"final_text":"live reply"}',
  });
  const runner = { capture: realCapture, run: vi.fn<CaptureRunner['run']>().mockResolvedValue('') };
  const label = vi.fn();
  const patchFile = join(work, 'writer.patch');
  expect(() => replayCapture('record', runner, fixture, patchFile, label)).toThrow('only be replayed in demo mode');
  const replay = replayCapture('demo', runner, fixture, patchFile, label);
  await expect(replay.capture({ command: 'tirion', args: [], cwd: work, tirionRole: 'writer' })).rejects.toThrow('require a demo');
  const response = await callTirion(replay, replayBin, 'writer', writer, 'medium', work, work, 'write a test');
  expect(response.reply).toMatchObject({ answer: fixture.calls[0]?.answer, tokens: reply.tokens });
  expect(readFileSync(patchFile, 'utf8')).toBe(patch);
  expect(label).toHaveBeenCalledWith('writer', 'recorded reply from test-writer on 2026-01-02');
  expect(readFileSync(join(work, 'stderr.log'), 'utf8')).toContain('recorded reply from test-writer');
  expect(realCapture).not.toHaveBeenCalled();
  expect(replay.complete()).toBe(false);
  const live = await callTirion(runner, 'tirion', 'writer', writer, 'medium', work, work, 'write a test');
  expect(live.reply.answer).toBe('live reply');
  expect(realCapture).toHaveBeenCalledOnce();
});

it('captures real Writer edits and both model replies for a maintainer recording', async () => {
  const capture = vi.fn<CaptureRunner['capture']>().mockResolvedValue({ code: 0, signal: null, stderr: '', stdout: JSON.stringify({
    outcome: { status: 'completed' }, final_text: 'Actual model output', usage: { session: reply.tokens },
  }) });
  const runner = { capture, run: vi.fn<CaptureRunner['run']>().mockResolvedValue(patch) };
  const recording: Replies = { version: 1, calls: [] };
  const record = recordCapture(runner, { writer, reviewer }, recording.calls);
  for (const tirionRole of ['writer', 'reviewer'] as const) {
    await record({ command: 'tirion', args: [], cwd: work, tirionRole });
  }
  expect(capture).toHaveBeenCalledTimes(2);
  expect(runner.run).toHaveBeenCalledOnce();
  expect(recording.calls[0]).toMatchObject({ ...writer, role: 'writer', answer: 'Actual model output', tokens: reply.tokens, patch });
  expect(recording.calls[1]).toMatchObject({ ...reviewer, role: 'reviewer', answer: 'Actual model output', tokens: reply.tokens });
  expect(recording.calls[1]).not.toHaveProperty('patch');
  expect(Number.isFinite(Date.parse(recording.calls[0]?.at ?? ''))).toBe(true);
});

it('prints one plain sentence for old Node, missing dependencies and missing recordings', async () => {
  const demo = join(work, 'demo');
  mkdirSync(demo);
  writeFileSync(join(work, 'package.json'), '{"type":"module"}');
  const copy = join(demo, 'launch.js');
  writeFileSync(copy, readFileSync(launcher));
  writeFileSync(join(demo, 'runtime.js'), readFileSync(join(root, 'demo', 'runtime.js')));
  const older = join(work, 'older.js');
  writeFileSync(older, 'Object.defineProperty(process.versions, "node", { value: "22.17.0" });');
  for (const [args, message] of [
    [['--import', pathToFileURL(older).href, copy], 'Install Node.js 22.18 or newer, then run the demo again.'],
    [[copy], 'Run npm ci, then run the demo again.'],
  ] as const) {
    await expect(run(process.execPath, args)).rejects.toMatchObject({ stdout: '', stderr: `${message}\n`, code: 1 });
  }
  for (const [dir, file] of [['typescript/bin', 'tsc'], ['vitest', 'vitest.mjs'], ['@future-agi/omega-core', 'package.json']] as const) {
    const path = join(work, 'node_modules', dir);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, file), '');
  }
  await expect(run(process.execPath, [copy])).rejects.toMatchObject({ stdout: '', stderr: `${missingRecordings}\n`, code: 1 });
});

it('runs the demo offline with real tests, restarts Hunt and seals the report', async () => {
  const rec = join(work, 'recordings');
  mkdirSync(rec);
  saveScan(rec);
  writeFileSync(join(rec, 'replies.json'), JSON.stringify(fixture));
  await run(process.execPath, [join(root, 'demo', 'runtime.js'), work]);
  const dist = join(work, 'dist');
  const checked = (args: string[], cwd: string) => run(process.execPath, args, { timeout: 165_000, cwd }).catch((error: unknown) => {
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') throw new Error(`${error.message}\n${error.stdout}`, { cause: error });
    throw error;
  });
  await checked([join(modules, 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json', '--outDir', dist], root);
  const { stdout } = await checked([join(dist, 'demo', 'main.js'), 'demo', root, work, rec], work);
  expect(stdout).toContain(scoutLabel);
  expect(stdout).toContain('Killed Hunt after it finished and journaled the baseline tests.');
  expect(stdout).toMatch(/picked up again, [1-9]\d* finished steps kept/);
  expect(stdout).toContain('would open a PR: Add tests for strings');
  expect(stdout).toContain('Morning report:');
  expect(stdout.trimEnd().split('\n').at(-1)).toContain('Night over:');
  const state = join(work, 'state');
  const runs = join(work, 'project', 'runs');
  const htmlFile = readdirSync(runs).find((file) => file.endsWith('.html')) ?? '';
  const html = readFileSync(join(runs, htmlFile), 'utf8');
  expect(html).toContain('<title>The Graveyard Shift — Demo');
  expect(html).toContain('class="masthead">The Graveyard Shift — Demo');
  expect(html).toContain('recorded replies, sample library');
  expect(html).toContain('recorded reply from test-reviewer on 2026-01-02');
  const nightFile = readdirSync(runs).find((file) => file.startsWith('night-')) ?? '';
  const log = readFileSync(join(runs, nightFile), 'utf8');
  expect(log.match(/recorded reply from test-writer/g)).toHaveLength(1);
  expect(log).toContain('recorded reply from test-reviewer on 2026-01-02');
  expect(log).toContain('verifier');
  expect(log).toContain('accepted');
  expect(verifyLedger(state).count).toBeGreaterThanOrEqual(2);
  expect(existsSync(join(state, 'remote'))).toBe(false);
  expect(readFileSync(join(state, 'pr-previews', 'strings-index.ts.patch'), 'utf8')).toContain('leaves an existing prefix alone');
}, 210_000);
