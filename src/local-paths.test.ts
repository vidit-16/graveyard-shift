import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { pathRedactor, redactLocalPaths } from './local-paths.js';

it('replaces the Windows copy root in stack traces and Vitest output without changing the suffixes', () => {
  const redact = pathRedactor('D:\\User Name\\tmp\\gs-repro-Abc', '<temp copy>');
  expect(redact('    at d:/User Name/tmp/gs-repro-Abc/pkgs/core/test.ts:9:32\r\n' +
    ' RUN  v5.0.1 D:\\User Name\\tmp\\gs-repro-Abc\\pkgs\\core\r\n' +
    'JSON report written to d:/User Name/tmp/gs-repro-Abc\r\n' +
    'Other: D:/User Name/tmp/gs-repro-Abcd/test.ts')).toBe(
    '    at <temp copy>/pkgs/core/test.ts:9:32\r\n' +
    ' RUN  v5.0.1 <temp copy>\\pkgs\\core\r\n' +
    'JSON report written to <temp copy>\r\n' +
    'Other: D:/User Name/tmp/gs-repro-Abcd/test.ts');
});

it('replaces POSIX roots in paths and file URLs, leaving relative and differently cased paths alone', () => {
  const redact = pathRedactor('/var/tmp/gs-repro-Abc user', '<temp copy>');
  expect(redact('(/var/tmp/gs-repro-Abc user/test.ts:2:3)\n' +
    'file:///var/tmp/gs-repro-Abc%20user/test.ts\n' +
    'var/tmp/gs-repro-Abc user/test.ts /var/tmp/gs-repro-abc user/test.ts')).toBe(
    '(<temp copy>/test.ts:2:3)\n<temp copy>/test.ts\n' +
    'var/tmp/gs-repro-Abc user/test.ts /var/tmp/gs-repro-abc user/test.ts');
});

it('trims long runs of mixed trailing separators and leaves separator-only roots unredacted', () => {
  const separators = '/\\'.repeat(10_000);
  const text = '/var/tmp/gs-repro-Abc/report.txt';
  const redact = pathRedactor(`/var/tmp/gs-repro-Abc${separators}`, '<root>');
  expect(redact(text)).toBe('<root>/report.txt');
  expect(pathRedactor(separators, '<root>')(text)).toBe(text);
});

it.each([
  { root: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Report Cache', windows: true },
  { root: '/var/tmp/Runner~1/Report Cache[old]', windows: false },
])('redacts Node file URLs and raw paths for $root', ({ root, windows }) => {
  const redact = pathRedactor(root, '<root>');
  const url = pathToFileURL(root, { windows }).href;
  const encoded = url.replace(/~|%7e/gi, '%7E');
  const lowerHex = encoded.replace(/%[\da-f]{2}/gi, (escape) => escape.toLowerCase());
  for (const variant of [url, encoded, lowerHex]) {
    expect(redact(`${variant}/report%20cache.txt`)).toBe('<root>/report%20cache.txt');
    expect(redact(`${variant}Extra/report.txt`)).toBe(`${variant}Extra/report.txt`);
    expect(redact(`prefix-${variant}/report.txt`)).toBe(`prefix-${variant}/report.txt`);
  }
  expect(redact(`${root}/report cache.txt`)).toBe('<root>/report cache.txt');
  if (!windows) {
    const differentCase = url.replace('Runner', 'runner');
    expect(redact(`${differentCase}/report.txt`)).toBe(`${differentCase}/report.txt`);
  }
});

it('redacts other paths in the current OS temp and home directories', () => {
  const temp = join(tmpdir(), 'report cache.txt');
  const home = join(homedir(), 'report cache.txt');
  expect(redactLocalPaths(`File: ${pathToFileURL(temp).href}\nHome: ${home.replaceAll('\\', '/')}`)).toBe(
    'File: [OS temp]/report%20cache.txt\nHome: [home]/report cache.txt');
});
