import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CaptureRunner } from '../scout/runner.js';
import type { MutationReport } from '../scout/survivors.js';
import { git } from '../shipper/fixture.test-support.js';
import { missingRecordings } from './replies.js';
import { demoCommands, loadScan, scoutFile } from './scanner.js';
import { isolate, name, paths, prepare, recordingTools, type Paths } from './workspace.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const library = join(root, 'demo', name);
const recording = scoutFile(join(root, 'demo', 'recordings'));
const invalid = 'Demo Scout recording does not match the sample library';
const labels = 'src/labels/index.ts';
const numbers = 'src/numbers/index.ts';
const strings = 'src/strings/index.ts';
let p: Paths;
beforeEach(() => { p = paths(root, mkdtempSync(join(tmpdir(), 'gs-demo-workspace-'))); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(p.work, { recursive: true, force: true, maxRetries: 5 });
});

it('prepares a committed sample and offline target and isolates Git and replay settings', async () => {
  const replayEnv = { Git_DIR: 'unexpected', GS_TARGET: 'unexpected', KEEP: 'kept' };
  const recordingEnv = { ...replayEnv };
  isolate(p.work, true, replayEnv);
  isolate(p.work, false, recordingEnv);
  expect(replayEnv).not.toHaveProperty('Git_DIR');
  expect(replayEnv).not.toHaveProperty('GS_TARGET');
  expect(recordingEnv).toMatchObject({ GS_TARGET: 'unexpected', KEEP: 'kept' });
  const scratch = join(p.work, 'scratch');
  expect(replayEnv).toMatchObject({ TMP: scratch, TEMP: scratch, TMPDIR: scratch, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(p.work, 'empty.gitconfig'), GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', CI: 'true' });
  expect(readFileSync(join(p.work, 'empty.gitconfig'), 'utf8')).toBe('');

  const head = await prepare(p, (args, cwd) => git(args, cwd, replayEnv));
  expect((await git(['rev-parse', 'HEAD'], p.sample, replayEnv)).trim()).toBe(head);
  expect(head).toMatch(/^[0-9a-f]{40,64}$/);
  expect(readFileSync(join(p.sample, labels))).toEqual(readFileSync(join(library, labels)));
  expect(readFileSync(join(p.project, 'templates', 'stryker.gs.mjs.template'))).toEqual(readFileSync(join(root, 'demo', 'scout.config.js')));
  expect(JSON.parse(readFileSync(join(p.project, 'targets', `${name}.json`), 'utf8'))).toEqual({ repo: p.sample, packageDir: '.',
    install: 'demo-link-tools', addStryker: 'demo-link-tools', mutate: [labels, numbers, strings],
    testCommand: 'node ./node_modules/vitest/vitest.mjs run' });
});

it('refuses the repository and an existing or linked destination without overwriting it', async () => {
  await expect(prepare(paths(root, root))).rejects.toThrow('outside the repository');
  await expect(prepare(paths(root, library))).rejects.toThrow('outside the repository');
  const outside = join(p.work, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'untouched');
  symlinkSync(outside, p.sample, 'junction');
  await expect(prepare(p)).rejects.toThrow('fresh temporary folder');
  expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('untouched');
  expect(existsSync(p.stateDir)).toBe(false);
  rmSync(p.sample);
  mkdirSync(p.project);
  await expect(prepare(p)).rejects.toThrow('fresh temporary folder');
  expect(existsSync(p.sample)).toBe(false);
});

it('does not change the environment or reuse unsafe scratch and Git configuration paths', () => {
  const env = { GIT_DIR: 'keep' };
  const config = join(p.work, 'empty.gitconfig');
  writeFileSync(config, 'not the demo config');
  expect(() => { isolate(p.work, true, env); }).toThrow('unsafe scratch or Git configuration paths');
  expect(readFileSync(config, 'utf8')).toBe('not the demo config');
  expect(existsSync(join(p.work, 'scratch'))).toBe(false);
  rmSync(config);
  const elsewhere = join(p.work, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(p.work, 'scratch'), 'junction');
  expect(() => { isolate(p.work, true, env); }).toThrow('unsafe scratch or Git configuration paths');
  expect(env).toEqual({ GIT_DIR: 'keep' });
  expect(existsSync(config)).toBe(false);
});

it('requires npm to install unavailable recording tools', async () => {
  vi.stubEnv('npm_execpath', undefined);
  await expect(recordingTools(paths(p.work, p.work))).rejects.toThrow('Use npm run demo:record to install the recording tools.');
  expect(existsSync(join(p.work, 'tooling'))).toBe(false);
});

it('loads the recorded mutants and diagnoses missing, stale, and malformed copies', () => {
  const file = scoutFile(p.work);
  expect(() => loadScan(file, library)).toThrow(missingRecordings);
  const recorded = loadScan(recording, library);
  expect(recorded.survivors.map(({ file, line, replacement, status }) => [file, line, replacement, status])).toEqual([
    [labels, 3, '""', 'NoCoverage'], [labels, 3, 'false', 'Survived'],
    [numbers, 3, 'left > right', 'Survived'], [strings, 8, 'text.endsWith(prefix)', 'Survived'],
  ]);
  const raw = readFileSync(recording, 'utf8');
  for (const altered of [raw.replace('Choose the unit label', 'Choose a label'), raw.replace('"column":24', '"column":999'),
    raw.replaceAll('Survived', 'Killed').replaceAll('NoCoverage', 'Killed'), '{invalid json', '{"files":{}}']) {
    writeFileSync(file, altered);
    expect(() => loadScan(file, library)).toThrow(invalid);
  }
  cpSync(library, p.sample, { recursive: true });
  writeFileSync(file, raw);
  writeFileSync(join(p.sample, labels), 'changed source');
  expect(() => loadScan(file, p.sample)).toThrow(invalid);
});

it('forwards recording mode to the installed Stryker entry rather than replaying JSON', async () => {
  const run = vi.fn<CaptureRunner['run']>().mockResolvedValue('Stryker output');
  const runner = demoCommands({ run, capture: vi.fn() }, p.modules, p.stateDir, p.scout, library,
    { stryker: { entry: 'fixture-entry.js', plugin: 'fixture-plugin.js' } });
  const env = { GS_STRYKER_REPORT: join(p.work, 'output.json') };
  await expect(runner.run({ command: 'npx', args: ['--no-install', 'stryker', 'run'], cwd: p.work, env })).resolves.toBe('Stryker output');
  expect(run).toHaveBeenCalledExactlyOnceWith({ command: process.execPath, args: ['fixture-entry.js', 'run'], cwd: p.work,
    env: { ...env, GS_DEMO_STRYKER_PLUGIN: 'fixture-plugin.js' } });
  expect(existsSync(env.GS_STRYKER_REPORT)).toBe(false);
});

it('replays the scan, routes commands locally, and restores the source after live mutant checks', async () => {
  const recorded = loadScan(recording, library);
  const fallback = { run: vi.fn<CaptureRunner['run']>().mockResolvedValue('fallback'), capture: vi.fn<CaptureRunner['capture']>() };
  mkdirSync(p.stateDir);
  const runner = demoCommands(fallback, p.modules, p.stateDir, p.scout, library, { recorded });
  const report = join(p.stateDir, 'results.json');
  const stryker = { command: 'npx', args: ['--no-install', 'stryker', 'run', `${labels}:3-3`], cwd: p.scout };
  const env = { GS_STRYKER_REPORT: report };
  try {
    await expect(runner.run(stryker)).rejects.toThrow('has no report path');
    await expect(runner.run({ ...stryker, env })).resolves.toBe('');
    expect(readFileSync(report, 'utf8')).toBe(recorded.text);
    await expect(runner.run({ command: 'git', args: ['clone', p.work, p.sample], cwd: p.work })).rejects.toThrow('only checks out the bundled sample');
    await runner.run({ command: 'git', args: ['clone', library, p.sample], cwd: p.work });
    await runner.run({ command: 'demo-link-tools', args: [], cwd: p.sample });
    const shim = readFileSync(join(p.sample, 'node_modules', 'vitest', 'vitest.mjs'), 'utf8');
    expect(shim).toMatch(/^import "file:.*\/vitest\/vitest\.mjs";/);
    const source = join(p.sample, labels);
    const original = readFileSync(source, 'utf8').replaceAll(/\r?\n/g, '\r\n');
    writeFileSync(source, original);
    const test = join(p.sample, 'src', 'labels', 'test.ts');
    writeFileSync(test, `${readFileSync(test, 'utf8')}\nit('checks the singular', () => expect(itemLabel(1)).toBe('item'));\n`);
    await expect(runner.run({ ...stryker, cwd: p.sample, env })).resolves.toBe('');
    const data = JSON.parse(readFileSync(report, 'utf8')) as MutationReport;
    expect(Object.keys(data.files)).toEqual([labels]);
    expect(data.files[labels]?.mutants.map(({ replacement, status }) => [replacement, status])).toEqual([['""', 'Killed'], ['false', 'Killed']]);
    expect(readFileSync(source, 'utf8')).toBe(original);
    await runner.run({ ...stryker, args: ['--no-install', 'stryker', 'run', `${numbers}:3-3`], cwd: p.sample, env });
    const equivalent = JSON.parse(readFileSync(report, 'utf8')) as MutationReport;
    expect(equivalent.files[numbers]?.mutants).toMatchObject([{ replacement: 'left > right', status: 'Survived' }]);
    expect(existsSync(join(p.stateDir, 'sample-mutant-vitest.json'))).toBe(false);
    const request = { command: 'node', args: ['./node_modules/vitest/vitest.mjs', 'run', '--reporter=verbose', '--no-color'], cwd: p.sample };
    await expect(runner.run(request)).resolves.toContain('checks the singular');
    expect((await runner.run({ command: 'node', args: ['--version'], cwd: p.sample })).trim()).toBe(process.version);
    await expect(runner.run({ command: 'node', args: ['does-not-exist.cjs'], cwd: p.sample })).rejects.toThrow(/node exited with 1/);
    const other = { command: 'custom-tool', args: [], cwd: p.sample };
    await expect(runner.run(other)).resolves.toBe('fallback');
    expect(fallback.run).toHaveBeenCalledExactlyOnceWith(other);
  } finally { await runner.close(); }
});
