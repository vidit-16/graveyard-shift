import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeCheckout, resetSource } from './git.js';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

describe('Scout Git checkout', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gs-git-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('repairs a real CRLF checkout and dirty src without discarding installed package changes', async () => {
    git(['init', '--quiet', '--template='], dir);
    git(['config', '--local', 'core.autocrlf', 'false'], dir);
    mkdirSync(join(dir, 'pkgs', 'core', 'src'), { recursive: true });
    const pkg = join(dir, 'pkgs', 'core');
    writeFileSync(join(dir, 'README.txt'), 'line one\nline two\n');
    writeFileSync(join(dir, 'package.json'), '{"name":"example"}\n');
    writeFileSync(join(pkg, 'src', 'index.ts'), 'export const value = 1;\n');
    git(['add', '.'], dir);
    git(['-c', 'user.name=Scout test', '-c', 'user.email=scout@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial files.'], dir);
    git(['config', '--local', 'core.autocrlf', 'true'], dir);
    rmSync(join(dir, 'README.txt'));
    git(['checkout-index', '--', 'README.txt'], dir);
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toBe('line one\r\nline two\r\n');
    const installed = '{"name":"example","devDependencies":{"stryker":"10"}}\r\n';
    writeFileSync(join(dir, 'package.json'), installed);
    writeFileSync(join(pkg, 'src', 'index.ts'), 'export const value = 2;\r\n');
    writeFileSync(join(pkg, 'src', 'untracked.ts'), '');
    const run = (args: string[], cwd: string) => Promise.resolve(git(args, cwd));

    await resetSource(run, pkg);
    await normalizeCheckout(run, dir);
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toBe('line one\nline two\n');
    expect(readFileSync(join(pkg, 'src', 'index.ts'), 'utf8')).toBe('export const value = 1;\n');
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(installed);
    expect(git(['config', '--local', 'core.autocrlf'], dir).trim()).toBe('false');
    expect(git(['status', '--porcelain'], dir).trimEnd()).toBe(' M package.json');
  });
});
