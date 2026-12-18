import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runScout } from './index.js';
import type { Command } from './runner.js';
import { loadTarget } from './target.js';
import { acquireLock } from './lock.js';

const fixture = readFileSync(new URL('./fixtures/mutation.json', import.meta.url), 'utf8');
const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const checkout = ['checkout', '--', 'src'];
const clean = ['clean', '-fd', '--', 'src'];
const isMutation = ({ command, args }: Command) => command === 'npx' && args[1] === 'stryker';

describe('Scout', () => {
  let root: string;
  let stateDir: string;
  let packageDir: string;
  let sha: string;
  let checkedOut: string;
  let failedBatch: string | undefined;
  let calls: Command[];
  let runner: { run: (command: Command) => Promise<string> };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gs-scout-'));
    stateDir = join(root, 'state');
    packageDir = join(stateDir, 'work', 'date-fns', 'scout', 'pkgs', 'core');
    sha = oldSha;
    checkedOut = oldSha;
    failedBatch = undefined;
    calls = [];
    mkdirSync(join(root, 'targets'));
    mkdirSync(join(root, 'templates'));
    writeFileSync(join(root, 'targets', 'date-fns.json'), JSON.stringify(loadTarget(process.cwd(), 'date-fns')));
    for (const config of ['stryker.gs.mjs', 'vitest.stryker.config.ts']) {
      const template = `${config}.template`;
      writeFileSync(join(root, 'templates', template), readFileSync(join('templates', template)));
    }
    runner = { run: vi.fn((request: Command) => {
      calls.push(request);
      const [verb, , , , cloneDir] = request.args;
      if (request.command === 'git' && verb === 'ls-remote') return Promise.resolve(`${sha}\tHEAD\n${oldSha}\trefs/remotes/origin/HEAD\n`);
      if (request.command === 'git' && verb === 'rev-parse') return Promise.resolve(`${checkedOut}\n`);
      if (request.command === 'git' && verb === 'clone') {
        if (!cloneDir) throw new Error('Missing fake clone destination');
        for (let i = 0; i < 16; i++) {
          const source = join(cloneDir, 'pkgs', 'core', 'src', String(i).padStart(2, '0'), 'index.ts');
          mkdirSync(dirname(source), { recursive: true });
          writeFileSync(source, 'const ok = true;\n');
        }
      }
      if (request.command === 'git' && request.args[1] === '--detach') checkedOut = sha;
      if (isMutation(request)) {
        const report = request.env?.GS_STRYKER_REPORT;
        if (!report) throw new Error('Missing reporter filename');
        if (request.args.at(-1) === failedBatch) {
          writeFileSync(report, '{');
          return Promise.reject(new Error('crash during batch'));
        }
        writeFileSync(report, fixture);
      }
      return Promise.resolve('');
    }) };
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const run = () => runScout(root, { stateDir, target: 'date-fns' }, runner);
  const commands = () => calls.map(({ command, args }) => [command, ...args]);

  it('resets src before any other command on restart and replays all finished activities', async () => {
    expect(await run()).toBe(6);
    expect(commands().slice(0, 3).map((command) => command.slice(0, 2))).toEqual([
      ['git', 'ls-remote'], ['git', 'clone'], ['git', 'checkout'],
    ]);
    expect(commands()).toContainEqual(['npx', '--yes', 'pnpm@10', 'install', '--frozen-lockfile']);
    expect(commands()).toContainEqual(['npx', '--yes', 'pnpm@10', 'add', '-D', '-w', '@stryker-mutator/core@10.1.1', '@stryker-mutator/vitest-runner@10.1.1']);
    const mutations = calls.filter(isMutation);
    expect(mutations.map(({ args }) => args.filter((arg) => arg === '--mutate').length)).toEqual([1, 1]);
    expect(mutations.map(({ args }) => args.at(-1)?.split(',').length)).toEqual([15, 1]);
    expect(readFileSync(join(packageDir, 'stryker.gs.mjs'), 'utf8')).toContain('inPlace: true');
    expect(readFileSync(join(packageDir, 'vitest.stryker.config.ts'), 'utf8')).toContain("pool: 'forks'");
    const reports = join(stateDir, 'reports', 'date-fns', oldSha);
    expect(readdirSync(reports)).toHaveLength(2);
    for (const file of readdirSync(reports)) expect(readFileSync(join(reports, file), 'utf8')).toBe(fixture);
    const summaryFile = join(stateDir, 'survivors.json');
    const summary = readFileSync(summaryFile, 'utf8');
    expect(summary.indexOf('src/a/index.ts')).toBeLessThan(summary.indexOf('src/z/index.ts'));

    calls.length = 0;
    expect(await run()).toBe(6);
    // Reset and the upstream HEAD lookup are startup bookkeeping, not journaled activities.
    expect(commands()).toEqual([
      ['git', ...checkout], ['git', ...clean],
      ['git', 'ls-remote', '--exit-code', '--', 'https://github.com/vidit-16/date-fns.git', 'HEAD'],
    ]);
    expect(calls.slice(0, 2).map(({ cwd }) => cwd)).toEqual([packageDir, packageDir]);
    expect(readFileSync(summaryFile, 'utf8')).toBe(summary);
    const logs = readdirSync(join(root, 'runs'));
    expect(logs).toHaveLength(2);
    const replayLog = readFileSync(join(root, 'runs', logs[1] ?? ''), 'utf8');
    expect(replayLog).toContain('"step":"summary","event":"replayed","duration":0');
  });

  it('reruns only the interrupted batch and starts fresh when upstream advances', async () => {
    failedBatch = 'src/15/index.ts';
    await expect(run()).rejects.toThrow(/batch:2:.*crash during batch/);
    expect(existsSync(join(stateDir, 'survivors.json'))).toBe(false);
    failedBatch = undefined;
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(calls.filter(isMutation).map(({ args }) => args.at(-1))).toEqual(['src/15/index.ts']);
    expect(readdirSync(join(stateDir, 'reports', 'date-fns', oldSha))).toHaveLength(2);

    sha = newSha;
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(commands()).toContainEqual(['git', 'checkout', '--detach', newSha]);
    expect(calls.filter(isMutation)).toHaveLength(2);
    expect(readdirSync(join(stateDir, 'reports', 'date-fns'))).toEqual([oldSha, newSha]);
  });

  it('does not begin a scan when the upstream HEAD response is malformed', async () => {
    sha = 'not-a-commit';
    await expect(run()).rejects.toThrow(/Could not read the HEAD commit/);
    expect(calls).toHaveLength(1);
  });

  it('does not start any commands if another Scout holds the state lock', async () => {
    mkdirSync(stateDir);
    const release = acquireLock(join(stateDir, 'scout-owner.sqlite'));
    try {
      await expect(run()).rejects.toThrow(/locked/);
      expect(calls).toHaveLength(0);
    } finally {
      release();
    }
  });
});
