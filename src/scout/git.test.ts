import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lineEndingRewritePath, normalizeCheckout, resetPackage } from './git.js';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

describe('Git EOL records', () => {
  it.each(['crlf', 'mixed'])('selects LF index files with %s checkout line endings and preserves raw paths', (eol) => {
    const path = ' docs/with spaces\tand a tab\nand newline.ts ';
    expect(lineEndingRewritePath(`i/lf    w/${eol}   attr/text eol=lf  \t${path}`)).toBe(path);
  });

  it.each(['i/crlf  w/crlf  attr/\tsrc/a.ts', 'i/lf    w/lf    attr/\tsrc/a.ts', 'i/lf    w/crlfoo attr/\tsrc/a.ts',
    'i/lf    w/crlf  attr/   src/a.ts', 'i/lf    w/crlf  attr/\t', ''])('ignores nonmatching or incomplete records: %j', (entry) => {
    expect(lineEndingRewritePath(entry)).toBeUndefined();
  });
});

describe('Scout Git checkout', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gs-git-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('repairs a CRLF checkout and restores tracked package files without removing configs or root install changes', async () => {
    git(['init', '--quiet', '--template='], dir);
    git(['config', '--local', 'core.autocrlf', 'false'], dir);
    mkdirSync(join(dir, 'pkgs', 'core', 'src'), { recursive: true });
    const pkg = join(dir, 'pkgs', 'core');
    writeFileSync(join(dir, 'README.txt'), 'line one\nline two\n');
    writeFileSync(join(dir, 'package.json'), '{"name":"example"}\n');
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    writeFileSync(join(pkg, 'src', 'index.ts'), 'export const value = 1;\n');
    const outsideSrc = ['examples', 'docs'].map((folder) => {
      mkdirSync(join(pkg, folder));
      const file = join(pkg, folder, 'example.ts');
      writeFileSync(file, 'export {};\n');
      return file;
    });
    writeFileSync(join(pkg, 'stryker-setup-1.js'), 'tracked');
    git(['add', '.'], dir);
    git(['-c', 'user.name=Scout test', '-c', 'user.email=scout@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial files.'], dir);
    git(['config', '--local', 'core.autocrlf', 'true'], dir);
    rmSync(join(dir, 'README.txt'));
    git(['checkout-index', '--', 'README.txt'], dir);
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toBe('line one\r\nline two\r\n');
    const installed = '{"name":"example","devDependencies":{"stryker":"10"}}\r\n';
    writeFileSync(join(dir, 'package.json'), installed);
    writeFileSync(join(pkg, 'src', 'index.ts'), 'export const value = 2;\r\n');
    const lock = 'lockfileVersion: 9\n# Stryker installed\n';
    writeFileSync(join(dir, 'pnpm-lock.yaml'), lock);
    for (const file of outsideSrc) writeFileSync(file, '// @ts-nocheck\nexport {};\n');
    const untrackedSource = join(pkg, 'src', 'untracked.ts');
    writeFileSync(untrackedSource, '');
    const configs = ['stryker.gs.mjs', 'vitest.stryker.config.ts'].map((file) => join(pkg, file));
    for (const config of configs) writeFileSync(config, 'generated config');
    const orphan = join(pkg, 'stryker-setup-20.js');
    const untouched = [join(pkg, 'stryker-setup-special.js'), join(pkg, 'docs', 'stryker-setup-20.js')];
    writeFileSync(orphan, 'left by Stryker');
    for (const file of untouched) writeFileSync(file, 'leave alone');
    const run = (args: string[], cwd: string) => Promise.resolve(git(args, cwd));

    await resetPackage(run, dir, pkg);
    await normalizeCheckout(run, dir);
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toBe('line one\nline two\n');
    expect(readFileSync(join(pkg, 'src', 'index.ts'), 'utf8')).toBe('export const value = 1;\n');
    for (const file of outsideSrc) expect(readFileSync(file, 'utf8')).toBe('export {};\n');
    expect(existsSync(untrackedSource)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(join(pkg, 'stryker-setup-1.js'), 'utf8')).toBe('tracked');
    for (const file of untouched) expect(readFileSync(file, 'utf8')).toBe('leave alone');
    for (const config of configs) expect(readFileSync(config, 'utf8')).toBe('generated config');
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(installed);
    expect(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')).toBe(lock);
    expect(git(['config', '--local', 'core.autocrlf'], dir).trim()).toBe('false');
    expect(git(['status', '--porcelain', '--untracked-files=no'], dir).trimEnd()).toBe(' M package.json\n M pnpm-lock.yaml');
  }, 30_000);

  it('resets a checkout with leftover locks, but leaves the locks of a surrounding repository alone', async () => {
    git(['init', '--quiet', '--template='], dir);
    git(['config', '--local', 'core.autocrlf', 'false'], dir);
    mkdirSync(join(dir, 'src'));
    const file = join(dir, 'src', 'index.ts');
    writeFileSync(file, 'export const value = 1;\n');
    git(['add', '.'], dir);
    git(['-c', 'user.name=Scout test', '-c', 'user.email=scout@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial files.'], dir);
    writeFileSync(file, 'export const value = 2;\n');
    const locks = ['index.lock', 'HEAD.lock', 'config.lock'].map((name) => join(dir, '.git', name));
    for (const lock of locks) writeFileSync(lock, '');
    const run = async (args: string[], cwd: string) => Promise.resolve(git(args, cwd));
    expect(() => git(['add', '.'], dir)).toThrow('index.lock');

    const damaged = join(dir, 'state', 'work', 'scout');
    mkdirSync(join(damaged, '.git'), { recursive: true });
    await expect(resetPackage(run, damaged, damaged, true)).rejects.toThrow();
    expect(locks.map((lock) => existsSync(lock))).toEqual([true, true, true]);

    await resetPackage(run, dir, dir, true);
    expect(locks.map((lock) => existsSync(lock))).toEqual([false, false, false]);
    expect(readFileSync(file, 'utf8')).toBe('export const value = 1;\n');
    git(['config', '--local', 'user.name', 'Scout test'], dir);
    git(['add', 'src'], dir);
  }, 30_000);
});
