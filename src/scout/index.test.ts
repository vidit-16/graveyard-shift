import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SqliteOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runScout } from './index.js';
import type { Command } from './runner.js';
import { loadTarget } from './target.js';
import { acquireLock } from './lock.js';

const fixture = readFileSync(new URL('./fixtures/mutation.json', import.meta.url), 'utf8');
const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const checkout = ['-c', 'core.autocrlf=false', 'checkout', '--', '.'];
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
      const [verb] = request.args;
      if (request.command === 'git' && verb === 'config') return Promise.resolve('core.autocrlf\nfalse\0');
      if (request.command === 'git' && verb === 'ls-remote') return Promise.resolve(`${sha}\tHEAD\n${oldSha}\trefs/remotes/origin/HEAD\n`);
      if (request.command === 'git' && verb === 'rev-parse') return Promise.resolve(`${checkedOut}\n`);
      if (request.command === 'git' && verb === 'clone') {
        const cloneDir = request.args.at(-1);
        if (!cloneDir) throw new Error('Missing fake clone destination');
        const leftover = join(cloneDir, 'pkgs', 'core', 'node_modules', '.stryker-tmp');
        mkdirSync(leftover, { recursive: true });
        mkdirSync(join(cloneDir, '.git'));
        writeFileSync(join(leftover, 'marker'), 'prior mutation run');
        const dirs = Array.from({ length: 16 }, (_, i) => [String(i).padStart(2, '0')]);
        for (const dir of [...dirs, ['tp', 'experimental']]) {
          const source = join(cloneDir, 'pkgs', 'core', 'src', ...dir, 'index.ts');
          mkdirSync(dirname(source), { recursive: true });
          writeFileSync(source, 'const ok = true;\n');
        }
      }
      if (request.command === 'git' && request.args[1] === '--detach') checkedOut = sha;
      if (isMutation(request)) {
        const report = request.env?.GS_STRYKER_REPORT;
        if (!report) throw new Error('Missing reporter filename');
        const scratch = request.env?.GS_STRYKER_TEMP_DIR;
        if (scratch) writeFileSync(join(request.cwd, scratch, 'marker'), 'current run');
        if (failedBatch && request.args.at(-1)?.split(',').includes(failedBatch)) {
          writeFileSync(report, '{');
          return Promise.reject(new Error('No tests were executed'));
        }
        writeFileSync(report, fixture);
      }
      return Promise.resolve('');
    }) };
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const run = () => runScout(root, { stateDir, target: 'date-fns' }, runner);
  const commands = () => calls.map(({ command, args }) => [command, ...args]);

  it.each(['clone', 'checkout'])('logs and retries a failed Git %s before publishing any scan', async (verb) => {
    const normal = runner.run;
    let failed = false;
    runner.run = (request) => {
      if (!failed && request.command === 'git' && request.args[0] === verb) {
        failed = true;
        return Promise.reject(new Error(`Injected Git ${verb} failure`));
      }
      return normal(request);
    };
    await expect(run()).rejects.toThrow(`Injected Git ${verb} failure`);
    expect(calls.filter(isMutation)).toHaveLength(0);
    const log = readdirSync(join(root, 'runs'))[0] ?? '';
    expect(readFileSync(join(root, 'runs', log), 'utf8')).toContain(`Injected Git ${verb} failure`);
    expect(await run()).toBe(6);
  });

  it('resets the package before any other command on restart and replays all finished activities', async () => {
    const abandonedClone = join(stateDir, 'work', 'date-fns', 'scout-cloning');
    mkdirSync(abandonedClone, { recursive: true });
    writeFileSync(join(abandonedClone, 'marker'), 'prior clone');
    expect(await run()).toBe(6);
    expect(readFileSync(join(abandonedClone, 'marker'), 'utf8')).toBe('prior clone');
    expect(commands().slice(0, 3).map((command) => command.slice(0, 2))).toEqual([
      ['git', 'ls-remote'], ['git', 'clone'], ['git', 'checkout'],
    ]);
    expect(commands()[1]?.slice(0, 5)).toEqual(['git', 'clone', '-c', 'core.autocrlf=false', '--no-checkout']);
    expect(commands()).toContainEqual(['npx', '--yes', 'pnpm@10', 'install', '--frozen-lockfile']);
    expect(commands()).toContainEqual(['npx', '--yes', 'pnpm@10', 'add', '-D', '-w', '@stryker-mutator/core@10.1.1', '@stryker-mutator/vitest-runner@10.1.1']);
    const mutations = calls.filter(isMutation);
    expect(mutations.map(({ args }) => args.filter((arg) => arg === '--mutate').length)).toEqual([1, 1]);
    expect(mutations.map(({ args }) => args.at(-1)?.split(',').length)).toEqual([15, 1]);
    const scratch = mutations.map(({ env }) => env?.GS_STRYKER_TEMP_DIR);
    expect(scratch).toEqual([expect.stringMatching(/^node_modules\/\.stryker-tmp-/), expect.stringMatching(/^node_modules\/\.stryker-tmp-/)]);
    expect(new Set(scratch).size).toBe(2);
    expect(readdirSync(join(packageDir, 'node_modules'))).toEqual(['.stryker-tmp']);
    expect(readFileSync(join(packageDir, 'node_modules', '.stryker-tmp', 'marker'), 'utf8')).toBe('prior mutation run');
    expect(readFileSync(join(packageDir, 'stryker.gs.mjs'), 'utf8')).toContain('inPlace: true');
    expect(readFileSync(join(packageDir, 'vitest.stryker.config.ts'), 'utf8')).toContain("pool: 'forks'");
    const reports = join(stateDir, 'reports', 'date-fns', oldSha);
    expect(readdirSync(reports)).toHaveLength(2);
    for (const file of readdirSync(reports)) expect(readFileSync(join(reports, file), 'utf8')).toBe(fixture);
    const summaryFile = join(stateDir, 'survivors.json');
    const summary = readFileSync(summaryFile, 'utf8');
    expect(JSON.parse(summary)).toMatchObject({ target: 'date-fns', sha: oldSha });
    expect(summary.indexOf('src/a/index.ts')).toBeLessThan(summary.indexOf('src/z/index.ts'));

    calls.length = 0;
    expect(await run()).toBe(6);
    // Reset and the upstream HEAD lookup are startup bookkeeping, not journaled activities.
    expect(commands()).toEqual([
      ['git', 'rev-parse', '--absolute-git-dir'], ['git', ...checkout], ['git', ...clean], ['git', 'ls-files', '--others', '-z', '--', ':(glob)stryker-setup-*.js'],
      ['git', 'config', '--local', '--null', '--list'],
      ['git', 'ls-remote', '--exit-code', '--', 'https://github.com/vidit-16/date-fns.git', 'HEAD'],
    ]);
    expect(calls.slice(0, 3).map(({ cwd }) => cwd)).toEqual([packageDir, packageDir, packageDir]);
    expect(readFileSync(summaryFile, 'utf8')).toBe(summary);
    const logs = readdirSync(join(root, 'runs'));
    expect(logs).toHaveLength(2);
    const replayLog = readFileSync(join(root, 'runs', logs[1] ?? ''), 'utf8');
    expect(replayLog).toMatch(/"step":"summary:[0-9a-f]+","event":"replayed","duration":0/);
  });

  it('takes the journaled pin instead of asking for a new remote HEAD', async () => {
    await run();
    sha = newSha;
    calls.length = 0;
    expect(await runScout(root, { stateDir, target: 'date-fns' }, runner, () => Promise.resolve(oldSha))).toBe(6);
    expect(calls.some(({ args }) => args[0] === 'ls-remote')).toBe(false);
    expect(readFileSync(join(stateDir, 'survivors.json'), 'utf8')).toContain(oldSha);
  });

  it('refreshes the Stryker config on resume when the template changes', async () => {
    const template = join(root, 'templates', 'stryker.gs.mjs.template');
    const config = join(packageDir, 'stryker.gs.mjs');
    const current = readFileSync(template, 'utf8');
    expect(current).toContain('disableTypeChecks: false');
    writeFileSync(template, current.replace(/^.*disableTypeChecks: false,\r?\n/m, ''));
    expect(await run()).toBe(6);
    expect(readFileSync(config, 'utf8')).not.toContain('disableTypeChecks');

    writeFileSync(template, current);
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(readFileSync(config, 'utf8')).toBe(current.replaceAll('\r\n', '\n'));
    expect(calls.map(({ command }) => command)).not.toContain('npx');
  });

  it('journals a failed batch, runs later batches, and retries only the failure once per restart', async () => {
    failedBatch = 'src/00/index.ts';
    expect(await run()).toBe(3);
    const mutations = calls.filter(isMutation);
    expect(mutations).toHaveLength(2);
    const cleanupAt = commands().findIndex((command) => command.join(' ') === ['git', ...checkout].join(' '));
    expect(cleanupAt).toBeGreaterThan(calls.indexOf(mutations[0] as Command));
    expect(cleanupAt).toBeLessThan(calls.indexOf(mutations[1] as Command));
    const reportDir = join(stateDir, 'reports', 'date-fns', oldSha);
    expect(readdirSync(reportDir)).toHaveLength(1);
    const summaryPath = join(stateDir, 'survivors.json');
    const readSummary = () => JSON.parse(readFileSync(summaryPath, 'utf8')) as { survivors: unknown[]; failedBatches: unknown[] };
    expect(readSummary().survivors).toHaveLength(3);
    expect(readSummary().failedBatches).toEqual([expect.objectContaining({ error: 'No tests were executed' })]);
    const log = readdirSync(join(root, 'runs'))[0] ?? '';
    expect(readFileSync(join(root, 'runs', log), 'utf8')).toMatch(/"step":"batch:1:[0-9a-f]+","event":"failed","duration":\d+,"error":"No tests were executed"/);

    calls.length = 0;
    expect(await run()).toBe(3);
    expect(calls.filter(isMutation)).toHaveLength(1);
    expect(readSummary().failedBatches).toHaveLength(1);
    const journal = await SqliteOmegaDurableTaskJournalStore.open(join(stateDir, 'journal.sqlite'));
    try {
      const failures = await journal.list({ epochId: oldSha, status: 'failed' });
      expect(failures).toHaveLength(2);
      expect(failures.every(({ stepId, error }) => stepId.startsWith('batch:1:') && error === 'No tests were executed')).toBe(true);
      expect(readSummary().failedBatches).toEqual([{ id: failures[0]?.stepId, files: mutations[0]?.args.at(-1)?.split(','), error: 'No tests were executed' }]);
    } finally {
      journal.close();
    }

    failedBatch = undefined;
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(calls.filter(isMutation)).toHaveLength(1);
    expect(readSummary().failedBatches).toEqual([]);
    expect(readSummary().survivors).toHaveLength(6);
    expect(readdirSync(reportDir)).toHaveLength(2);
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(calls.filter(isMutation)).toHaveLength(0);
  });

  it('applies the experimental folder exclusion even with a journal from before the exclusion', async () => {
    const current = loadTarget(root, 'date-fns');
    const manifest = join(root, 'targets', 'date-fns.json');
    writeFileSync(manifest, JSON.stringify({ ...current, mutate: current.mutate.filter((pattern) => pattern !== '!src/tp/**') }));
    failedBatch = 'src/tp/experimental/index.ts';
    expect(await run()).toBe(3);
    expect(calls.filter(isMutation).at(-1)?.args.at(-1)).toContain(failedBatch);
    writeFileSync(manifest, JSON.stringify(current));
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(calls.filter(isMutation).map(({ args }) => args.at(-1))).toEqual(['src/15/index.ts']);
    expect(readFileSync(join(stateDir, 'survivors.json'), 'utf8')).toContain('"failedBatches": []');
  });

  it('starts fresh when upstream advances', async () => {
    expect(await run()).toBe(6);
    sha = newSha;
    calls.length = 0;
    expect(await run()).toBe(6);
    expect(commands()).toContainEqual(['git', 'checkout', '--detach', newSha]);
    expect(calls.filter(isMutation)).toHaveLength(2);
    expect(new Set(readdirSync(join(stateDir, 'reports', 'date-fns')))).toEqual(new Set([oldSha, newSha]));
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
