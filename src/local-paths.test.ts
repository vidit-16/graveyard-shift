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

it('redacts other paths in the current OS temp and home directories', () => {
  const temp = join(tmpdir(), 'report cache.txt');
  const home = join(homedir(), 'report cache.txt');
  expect(redactLocalPaths(`File: ${pathToFileURL(temp).href}\nHome: ${home.replaceAll('\\', '/')}`)).toBe(
    'File: [OS temp]/report%20cache.txt\nHome: [home]/report cache.txt');
});
