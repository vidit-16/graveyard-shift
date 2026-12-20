import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseRefusals, permissionHooks, refusalMessage } from './permission.js';
import { safeModelError } from './tirion.js';

it('denies every hook payload using the same Node executable, including a script path with spaces', () => {
  const [event] = permissionHooks().hooks.PermissionRequest;
  const hook = event?.hooks[0];
  if (!hook?.args[0]) throw new Error('Missing hook command.');
  expect(event?.matcher).toBe('*');
  expect(hook.command).toBe(process.execPath);
  const dir = mkdtempSync(join(tmpdir(), 'gs hook test '));
  try {
    const script = join(dir, 'deny permission.mjs');
    copyFileSync(hook.args[0], script);
    for (const input of ['', '{broken JSON', '{"hook_event_name":"PermissionRequest","decision":"allow"}']) {
      const result = spawnSync(hook.command, [script], { input, encoding: 'utf8' });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim()).toBe('Denied: everything you need is in this folder. Use relative paths and do not search outside it.');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each([
  ['.env.production', false], ['src/.gitignore', false], ['.ssh', false], ['.aws/config', false],
  ['saved.env.txt', true], ['src/backup.git.txt', true], ['src/myCredentials.txt', false],
  ['src/mySECRET.txt', false], ['src/myToken.txt', false], ['src/myPassword.txt', false],
  ['src/myprivate-key.txt', false], ['src/myprivate_key.txt', false], ['src/privatekey.txt', true],
])('preserves prefix-only and anywhere-sensitive path matching for %s', (path, visible) => {
  const { denied } = parseRefusals(`tool: read_slice, ${path}, denied: private reason`, (value) => value);
  expect(denied).toEqual([visible ? { tool: 'read_slice', path } : { tool: 'read_slice' }]);
});

it('parses both refusal formats and never emits absolute paths, credentials, commands, or raw reasons', () => {
  const stderr = [
    'tool: glob, **/@date-fns/tz/package.json, denied: private reason',
    'tool: glob, **/@date-fns/tz/package.json, denied: duplicate',
    'tool: list_dir, "../with spaces", denied: private reason',
    'tool: read_slice, C:\\Users\\sample\\file.txt, denied: absolute',
    'tool: read_slice, /home/sample/file.txt, denied: absolute',
    'tool: grep, ../.env.production, denied: sensitive',
    'tool: read_slice, ../ghp_ExampleSecretValue.txt, denied: sensitive',
    'tool: shell, Get-Content ../file.txt, denied: command',
    'tool: invalid tool, denied: bad name',
    'tool: read_slice, marker.txt, completed normally',
    'permission: glob, **/marker.txt, denied under fail-on-ask: reads outside this workspace',
    'warning: unrelated denied: text',
  ].join('\r\n');
  const { denied, stop } = parseRefusals(stderr, safeModelError);
  expect(stop).toEqual({ tool: 'glob', path: '**/marker.txt' });
  expect(denied.map((item) => refusalMessage(item, true))).toEqual([
    'refused a search outside its folder (glob **/@date-fns/tz/package.json); the call went on',
    'refused an access request outside its folder (list_dir ../with spaces); the call went on',
    'refused an access request outside its folder (read_slice); the call went on',
    'refused a search outside its folder (grep); the call went on',
    'refused an access request outside its folder (shell); the call went on',
  ]);
  expect(refusalMessage({ tool: 'glob' }, false)).toContain('the call did not complete');
});
