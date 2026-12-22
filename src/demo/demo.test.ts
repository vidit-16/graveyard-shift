import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyLedger } from '../ledger.js';
import type { CaptureRunner } from '../scout/runner.js';
import { callTirion } from '../tirion.js';
import { loadReplies, missingRecordings, recordCapture, recordedModels, replayBin, replayCapture, replyLabel, type Replies } from './replies.js';
import { loadScan, scoutLabel } from './scanner.js';
import { demoRedactor, sampleSources } from './paths.js';
import { localDate, nightDate } from '../scout/log.js';
import type { Facts } from '../reporter/facts.js';
import type { MutationReport } from '../scout/survivors.js';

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
const approve = (reason: string) => ({ ...reply, ...reviewer, role: 'reviewer' as const, answer: JSON.stringify({ decision: 'approve', reason }) });
const fixture: Replies = { version: 1, calls: [
  { ...reply, ...writer, role: 'writer', answer: 'Leaves the existing prefix alone.', patch },
  approve('Checks that an existing prefix is not doubled.'),
] };
const labelPatch = `diff --git a/src/labels/test.ts b/src/labels/test.ts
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

let work: string;
beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'gs-demo-test-')); });
afterEach(() => { rmSync(work, { recursive: true, force: true, maxRetries: 5 }); });

function saveScan(dir: string) {
  const files: MutationReport['files'] = {};
  for (const file of sampleSources) files[file] = { source: readFileSync(join(root, 'demo', 'sample-lib', file), 'utf8').replaceAll('\r\n', '\n'), mutants: [] };
  const [labels, numbers, strings] = sampleSources;
  const add = (file: string, token: string, mutatorName: string, replacement: string, status = 'Survived') => {
    const data = files[file];
    if (!data) throw new Error(`Missing sample file: ${file}`);
    const lines = data.source.split('\n');
    const number = lines.findIndex((line) => line.includes(token));
    const column = (lines[number]?.indexOf(token) ?? -1) + 1;
    const location = { start: { line: number + 1, column }, end: { line: number + 1, column: column + token.length } };
    data.mutants.push({ location, mutatorName, replacement, status });
  };
  add(labels, 'count === 1', 'ConditionalExpression', 'false');
  add(labels, "'item'", 'StringLiteral', '""', 'NoCoverage');
  add(numbers, 'left >= right', 'EqualityOperator', 'left > right');
  add(strings, 'text.startsWith(prefix)', 'MethodExpression', 'text.endsWith(prefix)');
  add(strings, 'Math.max(0, max)', 'MethodExpression', 'Math.min(0, max)', 'Killed');
  writeFileSync(join(dir, 'scout.json'), JSON.stringify({ files, projectRoot: dir, config: { plugins: [join(dir, 'plugin.js')] } }));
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
  const normalized = loadScan(scan, library);
  expect(normalized.survivors).toHaveLength(4);
  expect(normalized.survivors[0]?.replacement).toBe('false');
  expect(Object.keys(normalized.report.files)).toEqual(sampleSources);
  expect(normalized.text).not.toContain('projectRoot');
  expect(normalized.text).not.toContain('plugins');
  expect(normalized.text).not.toContain('plugin.js');
  writeFileSync(scan, '{}');
  expect(() => loadScan(scan, library)).toThrow('Demo Scout recording does not match the sample library');
});

it('uses the local calendar day before noon without moving the official night boundary', () => {
  const morning = new Date(2026, 6, 11, 3, 30).getTime();
  expect(localDate(morning)).toBe('2026-07-11');
  expect(nightDate(morning)).toBe('2026-07-10');
});

it('redacts native paths, slash paths, file URLs and JSON-escaped paths', () => {
  const redact = demoRedactor(work, root);
  for (const path of [join(work, 'file'), join(work, 'file').replaceAll('\\', '/'), pathToFileURL(join(work, 'file')).href,
    JSON.stringify(join(work, 'file'))]) expect(redact(path)).toContain('<demo>');
  expect(redact(join(tmpdir(), 'other'))).toContain('<temp>');
  expect(redact(join(homedir(), 'other'))).toContain('<home>');
  expect(redact('pr-previews/example.patch')).toBe('pr-previews/example.patch');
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
    outcome: { status: 'completed' }, final_text: `Actual model output in ${join(work, 'sample')}`, usage: { session: reply.tokens },
  }) });
  const runner = { capture, run: vi.fn<CaptureRunner['run']>().mockResolvedValue(patch) };
  const recording: Replies = { version: 1, calls: [] };
  const record = recordCapture(runner, { writer, reviewer }, recording.calls, demoRedactor(work, root));
  for (const tirionRole of ['writer', 'reviewer'] as const) {
    await record({ command: 'tirion', args: [], cwd: work, tirionRole });
  }
  expect(capture).toHaveBeenCalledTimes(2);
  expect(runner.run).toHaveBeenCalledOnce();
  expect(recording.calls[0]).toMatchObject({ ...writer, role: 'writer', tokens: reply.tokens, patch });
  expect(recording.calls[1]).toMatchObject({ ...reviewer, role: 'reviewer', tokens: reply.tokens });
  expect(recording.calls.map(({ answer }) => answer)).toEqual(Array<string>(2).fill(`Actual model output in <demo>${join(work, 'sample').slice(work.length)}`));
  expect(JSON.stringify(recording)).not.toContain('gs-demo-test-');
  runner.run.mockResolvedValueOnce(`${patch}\n+${join(work, 'sample')}`);
  await expect(record({ command: 'tirion', args: [], cwd: work, tirionRole: 'writer' })).rejects.toThrow('test patch contains a local path');
  expect(recording.calls).toHaveLength(2);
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
  const modelReplies: Replies = { version: 1, calls: [
    { ...reply, ...writer, role: 'writer', answer: 'Tested the singular case.', patch: labelPatch },
    approve(`The test in ${join(work, 'writer', 'src', 'labels', 'test.ts')} checks the singular label.`),
    { ...reply, ...writer, role: 'writer', answer: 'EQUIVALENT: On ties both branches return the same whole number.' },
    approve('Both branches return the same number on a tie.'),
    ...fixture.calls,
  ] };
  writeFileSync(join(rec, 'replies.json'), JSON.stringify(modelReplies));
  await run(process.execPath, [join(root, 'demo', 'runtime.js'), work]);
  const dist = join(work, 'dist');
  const checked = (args: string[], cwd: string) => run(process.execPath, args, { timeout: 165_000, cwd }).catch((error: unknown) => {
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') throw new Error(`${error.message}\n${error.stdout}`, { cause: error });
    throw error;
  });
  await checked([join(modules, 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json', '--outDir', dist], root);
  const day = localDate(Date.now());
  const { stdout } = await checked([join(dist, 'demo', 'main.js'), 'demo', root, work, rec], work);
  expect(stdout).toContain(scoutLabel);
  expect(stdout).toContain('Scout found 4 survivors. Hunt is next. (demo pause)');
  const stop = 'Killed Hunt after it finished and journaled 2 survivors; more survivors remain.';
  expect(stdout).toContain(stop);
  const [before, after = ''] = stdout.split(stop);
  expect(before).toContain('Reviewer: approve (approved).');
  expect(before).not.toContain('picked up again,');
  expect(after).toMatch(/picked up again, [1-9]\d* finished steps kept/);
  expect(after.indexOf('picked up again,')).toBeLessThan(after.indexOf('writer: recorded reply'));
  expect(after).toContain('Reviewer: approve (equivalent).');
  expect(after).toContain('Reviewer: approve (approved).');
  expect(stdout).toContain('PR preview (not opened): Add tests for strings; patch saved at pr-previews/strings-index.ts.patch');
  expect(stdout).toContain(`Demo report: project/runs/report-${day}-sample-lib.html`);
  const closing = stdout.trimEnd().split('\n').at(-1);
  expect(closing).toContain('3 mutants killed by approved tests, 2 tests approved, 2 PRs previewed (demo: not opened); projected mutation score 20% → 80%.');
  const state = join(work, 'state');
  const runs = join(work, 'project', 'runs');
  const htmlFile = readdirSync(runs).find((file) => file.endsWith('.html')) ?? '';
  const html = readFileSync(join(runs, htmlFile), 'utf8');
  expect(html).toContain('<title>The Graveyard Shift — Demo');
  expect(html).toContain('class="masthead">The Graveyard Shift — Demo');
  expect(html).toContain('Recorded: the scan results, 3 replies from test-writer and 3 from test-reviewer, on 2 January 2026. Live: the test checks, the restart, the proof ledger and this report.');
  const notices = html.split('<section class="deaths">')[1]?.split('</section>')[0];
  expect(notices).toContain('<h2>Deaths</h2>');
  expect(notices?.match(/<article class="notice">/g)).toHaveLength(3);
  expect(notices).toContain('<h3>item<wbr>Label</h3><p>A small bug at line 3');
  expect(notices).toContain('<h3>ensure<wbr>Prefix</h3><p>A small bug at line 8');
  expect(notices).toContain('Caught by the test “uses the singular for one item”.');
  expect(notices).toContain('Caught by the test “leaves an existing prefix alone”.');
  expect(notices).toContain('Preview only, no PR opened · <code>pr-previews/strings-index.ts.patch</code>');
  expect(notices).not.toMatch(/<a |SonarQube|shipped/);
  const tests = html.split('<h2>The new tests</h2>')[1]?.split('</section>')[0];
  expect(tests).toContain('<td>uses the singular for one item</td>');
  expect(tests).toContain('<td>leaves an existing prefix alone</td>');
  expect(html).toContain('Mutants killed by approved tests</dt><dd>3');
  expect(html).toContain('Projected mutation score with approved tests</dt><dd>20% → 80%');
  expect(html).toContain('<h1>3 mutants caught.</h1><p class="standfirst">Demo: 2 pull requests previewed, none opened.</p>');
  expect(html).toContain('Harmless (the change makes no difference)');
  expect(html).not.toContain('got away');
  expect(html).not.toContain('Tests shipped');
  const markdown = readFileSync(join(runs, `report-${day}-sample-lib.md`), 'utf8');
  expect(markdown).toContain('Mutants killed by approved tests: 3');
  expect(markdown).toContain('Projected mutation score with approved tests: 20% (1/5) → 80% (4/5)');
  const json = readFileSync(join(runs, `report-${day}-sample-lib.json`), 'utf8');
  const facts = JSON.parse(json) as Facts;
  expect(facts.counts).toMatchObject({ prs: 0, killed: 0, approvedTests: 2 });
  expect(facts.demo?.killedKeys.map((key) => key.split(':')[0]).sort()).toEqual([
    'src/labels/index.ts', 'src/labels/index.ts', 'src/strings/index.ts',
  ]);
  const log = readFileSync(join(runs, `night-${day}-sample-lib.log`), 'utf8');
  expect(log).toMatch(new RegExp(`^Graveyard Shift — Demo — ${day}`));
  expect(log.trimEnd().split('\n').at(-1)).toBe(closing);
  expect(log.match(/recorded reply from test-writer/g)).toHaveLength(3);
  expect(log).toContain('recorded reply from test-reviewer on 2026-01-02');
  expect(log).toContain('verifier');
  expect(log).toContain('accepted');
  expect(verifyLedger(state).count).toBeGreaterThanOrEqual(2);
  expect(existsSync(join(state, 'remote'))).toBe(false);
  const stringsPatch = readFileSync(join(state, 'pr-previews', 'strings-index.ts.patch'), 'utf8');
  const labelsPatch = readFileSync(join(state, 'pr-previews', 'labels-index.ts.patch'), 'utf8');
  expect(stringsPatch).toContain('leaves an existing prefix alone');
  expect(labelsPatch).toContain('uses the singular for one item');
  for (const text of [stdout, log, json, markdown, html, labelsPatch, stringsPatch]) {
    expect(text).not.toContain('gs-demo-test-');
    expect(text).not.toContain(homedir());
  }
}, 210_000);
