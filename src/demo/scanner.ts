import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import type { CaptureRunner, Command } from '../scout/runner.js';
import { parseSurvivors, type MutationReport, type Survivor } from '../scout/survivors.js';
import { readRecording } from './replies.js';

export const scoutLabel = 'recorded Stryker results';
export const scoutFile = (dir: string) => join(dir, 'scout.json');
export const sampleSource = 'src/strings/index.ts';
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
    const files = Object.keys(report.files);
    const key = files[0];
    const scanned = key === undefined ? undefined : report.files[key];
    const source = readFileSync(join(sample, sampleSource), 'utf8').replaceAll('\r\n', '\n');
    if (files.length !== 1 || key?.replaceAll('\\', '/') !== sampleSource || scanned?.source.replaceAll('\r\n', '\n') !== source) throw new Error(invalid);
    const normalized = JSON.stringify({ ...report, files: { [sampleSource]: { ...scanned, source } } });
    const survivors = parseSurvivors(normalized);
    if (!survivors.length) throw new Error(invalid);
    for (const { line, column, endLine, endColumn, replacement, mutatorName } of survivors) {
      if (typeof replacement !== 'string' || typeof mutatorName !== 'string' || offset(source, line, column) >= offset(source, endLine, endColumn)) {
        throw new Error(invalid);
      }
    }
    return { text: normalized, survivors };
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
  options: { stryker: { plugin: string; entry: string } } | { recorded: ReturnType<typeof loadScan> }): CaptureRunner {
  const vitest = join(modules, 'vitest', 'vitest.mjs');
  const test = (cwd: string, args: readonly string[]): Command => ({ command: process.execPath, args: [vitest, 'run', ...args], cwd });
  const mutation = async (request: Command) => {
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
    const sourceFile = join(cwd, sampleSource);
    const original = readFileSync(sourceFile, 'utf8');
    const source = original.replaceAll('\r\n', '\n');
    const output = join(stateDir, 'sample-mutant-vitest.json');
    const mutants: MutationReport['files'][string]['mutants'] = [];
    try {
      for (const item of options.recorded.survivors) {
        const { file, line, column, endLine, endColumn, mutatorName, replacement } = item;
        if (!ranges.has(`${file}:${String(line)}-${String(endLine)}`)) continue;
        // The recorded result selects the exact mutation; only this actual test run determines its status.
        writeFileSync(sourceFile, apply(source, item));
        rmSync(output, { force: true });
        const result = await localCapture(test(cwd, ['--reporter=json', `--outputFile=${output}`]));
        const status = result.code === 0 ? 'Survived' : result.code === 1 && assertionFailure(output) ? 'Killed' : 'RuntimeError';
        mutants.push({ location: { start: { line, column }, end: { line: endLine, column: endColumn } }, mutatorName, replacement, status });
      }
    } finally {
      writeFileSync(sourceFile, original);
      rmSync(output, { force: true });
    }
    writeFileSync(reportFile, JSON.stringify({ files: { [sampleSource]: { source, mutants } } } satisfies MutationReport));
    return '';
  };
  return {
    ...runner,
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
      if (request.command === 'git' || request.command === 'node') {
        const { stdout, stderr, code, signal } = await localCapture(request.command === 'node' ? { ...request, command: process.execPath } : request);
        if (code === 0) return stdout;
        throw new Error(`${request.command} exited with ${signal ?? String(code)}: ${(stderr || stdout).trim()}`);
      }
      return runner.run(request);
    },
  };
}
