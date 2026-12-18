import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { CaptureRunner, Command } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { testFileFor } from '../writer/index.js';

const exec = promisify(execFile);
export async function git(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return (await exec('git', args, { cwd, env: { ...process.env, ...env }, maxBuffer: 8 * 1024 * 1024 })).stdout;
}

export const source = 'src/add/index.ts';
export const testPath = 'src/add/test.ts';
export const base = 'old\nend\n';
export const mutant = (line: number): Survivor => ({ file: source, line, column: 1, endLine: line, endColumn: 2,
  originalLine: 'a + b', mutatedLine: 'a - b', mutatorName: 'ArithmeticOperator', replacement: '-', status: 'Survived' });
export const candidates = [mutant(1), mutant(2), mutant(3)];

export function fixtureRunner(): CaptureRunner {
  return {
    capture: () => Promise.reject(new Error('Unexpected agent call.')),
    async run({ command, args, cwd, env }: Command) {
      if (command === 'git') return git(args, cwd, env);
      if (command === 'setup') return '';
      const range = args.includes('stryker') ? args[args.indexOf('--mutate') + 1] : undefined;
      const file = range?.split(':')[0] ?? source;
      const test = args.find((arg) => arg.startsWith('src/') && arg.endsWith('/test.ts')) ?? testFileFor(file);
      const names = readFileSync(join(cwd, test), 'utf8').trimEnd().split(/\r?\n/);
      const broken = names.includes('broken');
      if (args.includes('stryker')) {
        if (!env?.GS_STRYKER_REPORT) throw new Error('Mutation report path required.');
        writeFileSync(env.GS_STRYKER_REPORT, JSON.stringify({ files: { [file]: { mutants: candidates.map((item) => ({
          mutatorName: item.mutatorName, replacement: item.replacement,
          status: names.includes(`test ${String(item.line)}`) ? 'Killed' : 'Survived',
          location: { start: { line: item.line, column: 1 }, end: { line: item.line, column: 2 } },
        })) } } }));
      }
      const report = args.find((arg) => arg.startsWith('--outputFile='));
      if (report) writeFileSync(join(cwd, report.slice('--outputFile='.length)), JSON.stringify({ testResults: [{
        assertionResults: names.map((fullName) => fullName === 'broken'
          ? { fullName, status: 'failed', failureMessages: ['Test failed: expected true.'] } : { fullName, status: 'passed' }),
      }] }));
      if (broken) throw new Error('JSON report written to disk.');
      return '';
    },
  };
}

export async function fixtureRepo(repo: string) {
  mkdirSync(join(repo, dirname(testPath)), { recursive: true });
  await git(['init', '-b', 'main'], repo);
  await git(['config', '--local', 'core.autocrlf', 'false'], repo);
  writeFileSync(join(repo, testPath), base);
  writeFileSync(join(repo, source), 'first\nsecond\nthird\n');
  await git(['add', '--', 'src'], repo);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Create fixtures.'], repo);
  return (await git(['rev-parse', 'HEAD'], repo)).trim();
}

export async function proposal(repo: string, item: Survivor, text: string) {
  const path = testFileFor(item.file);
  writeFileSync(join(repo, path), `old\n${text}\nend\n`);
  try { return { key: survivorKey(item), claims: [item], patch: await git(['diff', '--', path], repo) }; }
  finally { writeFileSync(join(repo, path), base); }
}
