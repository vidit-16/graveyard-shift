import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import type { CaptureRunner, Command } from '../scout/runner.js';
import { parseSurvivors, type MutationReport, type Survivor } from '../scout/survivors.js';
import { sampleSources } from './paths.js';
import { readRecording } from './replies.js';

export const scoutLabel = 'recorded Stryker results';
export const scoutFile = (dir: string) => join(dir, 'scout.json');
const invalid = 'Demo Scout recording does not match the sample library; run npm run demo:record again.';

function offset(source: string, line: number, column: number) {
  const lines = source.split('\n');
  const text = lines[line - 1];
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || text === undefined || column < 1 || column > text.length + 1) {
    throw new Error(invalid);
  }
  return lines.slice(0, line - 1).reduce((n, item) => n + item.length + 1, column - 1);
}

export function loadScan(file: string, sample: string) {
  const text = readRecording(file);
  try {
    const report = JSON.parse(text) as MutationReport;
    const scanned = new Map(Object.entries(report.files).map(([key, data]) => [key.replaceAll('\\', '/'), data]));
    if (Object.keys(report.files).length !== sampleSources.length) throw new Error(invalid);
    const files: MutationReport['files'] = {};
    for (const file of sampleSources) {
      const entry = scanned.get(file);
      const source = readFileSync(join(sample, file), 'utf8').replaceAll('\r\n', '\n');
      if (entry?.source.replaceAll('\r\n', '\n') !== source) throw new Error(invalid);
      // Keep only replay inputs. Stryker's projectRoot, config and test metadata can contain machine paths.
      files[file] = { source, mutants: entry.mutants.map(({ location: { start, end }, mutatorName, replacement, status }) => {
        if (typeof replacement !== 'string' || typeof mutatorName !== 'string' || typeof status !== 'string' ||
            offset(source, start.line, start.column) >= offset(source, end.line, end.column)) throw new Error(invalid);
        const position = ({ line, column }: { line: number; column: number }) => ({ line, column });
        return { location: { start: position(start), end: position(end) }, mutatorName, replacement, status };
      }) };
    }
    const normalized = JSON.stringify({ files });
    const survivors = parseSurvivors(normalized);
    if (!survivors.length) throw new Error(invalid);
    return { text: normalized, survivors, report: { files } };
  } catch { throw new Error(invalid); }
}

export function linkTools(cwd: string, modules: string) {
  const packageDir = join(modules, 'vitest');
  const dir = join(cwd, 'node_modules', 'vitest');
  mkdirSync(dir, { recursive: true });
  const url = (file: string) => JSON.stringify(pathToFileURL(join(packageDir, file)).href);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vitest', type: 'module', exports: { '.': './index.js', './node': './node.js' } }));
  writeFileSync(join(dir, 'index.js'), `export * from ${url('dist/index.js')};\n`);
  writeFileSync(join(dir, 'node.js'), `export * from ${url('dist/node.js')};\n`);
  writeFileSync(join(dir, 'vitest.mjs'), `import ${url('vitest.mjs')};\n`);
}

function apply(source: string, { line, column, endLine, endColumn, replacement }: Survivor) {
  return source.slice(0, offset(source, line, column)) + replacement + source.slice(offset(source, endLine, endColumn));
}

function assertionFailure(file: string) {
  if (!existsSync(file)) return false;
  const data = JSON.parse(readFileSync(file, 'utf8')) as { testResults: { assertionResults: { failureMessages?: string[] }[] }[] };
  return data.testResults.some(({ assertionResults }) => assertionResults.some(({ failureMessages }) =>
    failureMessages?.some((message) => message.startsWith('AssertionError:'))));
}

// Reuse Vitest's server for consecutive identical checks on unchanged source, not the test results.
// Vitest still isolates each run and writes a new JSON report; Git and mutation edits close the server first.
function sampleTestsRunner(modules: string) {
  const exitCode = () => process.exitCode ?? 0;
  async function open(cwd: string, args: readonly string[], key: string) {
    const url = pathToFileURL(join(modules, 'vitest', 'dist', 'node.js')).href;
    const { parseCLI, createVitest } = await import(url) as typeof import('vitest/node');
    const { filter, options } = parseCLI(['vitest', 'run', ...args]);
    let output = '';
    const log = new Writable({ write(chunk: Buffer, _encoding, callback) { output += chunk.toString(); callback(); } });
    const ctx = await createVitest({ ...options, root: cwd, watch: false }, {}, { stdout: log, stderr: log });
    return { key, log, ctx, filter, output: () => { const text = output; output = ''; return text; } };
  }
  let session: Awaited<ReturnType<typeof open>> | undefined;
  const close = async () => {
    const active = session;
    session = undefined;
    if (active) {
      try { await active.ctx.close(); } finally { active.log.end(); }
    }
  };
  return {
    close,
    async run(cwd: string, args: readonly string[], reuse = false) {
      const key = JSON.stringify([cwd, args]);
      if (session?.key !== key || !reuse) await close();
      const active = session ??= await open(cwd, args, key);
      const previous = process.exitCode;
      process.exitCode = undefined;
      try {
        await active.ctx.start(active.filter);
        return { code: exitCode(), output: active.output() };
      } finally {
        process.exitCode = previous;
        if (!reuse) await close();
      }
    },
  };
}

// Demo commands run serially inside one worker. The restart checkpoint is reached only after its child commands exit.
function localCapture({ command, args, cwd, env }: Command): ReturnType<CaptureRunner['capture']> {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => { resolve({ stdout, stderr, code, signal }); });
  });
}

export function demoCommands(runner: CaptureRunner, modules: string, stateDir: string, scan: string, sample: string,
  options: { stryker: { plugin: string; entry: string } } | { recorded: ReturnType<typeof loadScan> }): CaptureRunner & { close: () => Promise<void> } {
  const test = sampleTestsRunner(modules);
  const mutation = async (request: Command) => {
    await test.close();
    if ('stryker' in options) {
      return runner.run({ ...request, command: process.execPath, args: [options.stryker.entry, ...request.args.slice(2)],
        env: { ...request.env, GS_DEMO_STRYKER_PLUGIN: options.stryker.plugin } });
    }
    const { cwd, args, env } = request;
    const reportFile = env?.GS_STRYKER_REPORT;
    if (!reportFile) throw new Error('Demo mutation command has no report path.');
    if (cwd === scan) {
      writeFileSync(reportFile, options.recorded.text);
      return '';
    }
    const ranges = new Set(args.at(-1)?.split(','));
    const output = join(stateDir, 'sample-mutant-vitest.json');
    const files: MutationReport['files'] = {};
    for (const item of options.recorded.survivors) {
      const { file, line, column, endLine, endColumn, mutatorName, replacement } = item;
      if (!ranges.has(file) && !ranges.has(`${file}:${String(line)}-${String(endLine)}`)) continue;
      const sourceFile = join(cwd, file);
      const original = readFileSync(sourceFile, 'utf8');
      const source = original.replaceAll('\r\n', '\n');
      const entry = files[file] ??= { source, mutants: [] };
      try {
        // The recorded result selects the exact mutation; only this actual test run determines its status.
        writeFileSync(sourceFile, apply(source, item));
        const result = await test.run(cwd, ['--reporter=json', `--outputFile=${output}`]);
        const status = result.code === 0 ? 'Survived' : result.code === 1 && assertionFailure(output) ? 'Killed' : 'RuntimeError';
        entry.mutants.push({ location: { start: { line, column }, end: { line: endLine, column: endColumn } }, mutatorName, replacement, status });
      } finally {
        writeFileSync(sourceFile, original);
        rmSync(output, { force: true });
      }
    }
    writeFileSync(reportFile, JSON.stringify({ files } satisfies MutationReport));
    return '';
  };
  return {
    ...runner,
    close: test.close,
    async run(request: Command) {
      if (request.command === 'demo-link-tools') {
        linkTools(request.cwd, modules);
        return '';
      }
      if (request.command === 'npx' && request.args[1] === 'stryker') return mutation(request);
      if (request.command === 'git' && request.args[0] === 'clone') {
        const [source, destination] = request.args.slice(-2);
        if (source !== sample || !destination) throw new Error('The demo only checks out the bundled sample library.');
        cpSync(source, destination, { recursive: true });
        return '';
      }
      if (request.command === 'node' && request.args[0] === './node_modules/vitest/vitest.mjs' && request.args[1] === 'run') {
        const { code, output } = await test.run(request.cwd, request.args.slice(2), true);
        if (code === 0) return output;
        throw new Error(`Vitest exited with ${String(code)}: ${output.trim()}`);
      }
      if (request.command === 'git' || request.command === 'node') {
        await test.close();
        const { stdout, stderr, code, signal } = await localCapture(request.command === 'node' ? { ...request, command: process.execPath } : request);
        if (code === 0) return stdout;
        throw new Error(`${request.command} exited with ${signal ?? String(code)}: ${(stderr || stdout).trim()}`);
      }
      return runner.run(request);
    },
  };
}
