import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { isEntryPoint } from './entry.js';

const run = promisify(execFile);

it('runs a command started from a linked folder but not when imported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-entry-'));
  try {
    const real = join(dir, 'real');
    const linked = join(dir, 'linked');
    mkdirSync(real);
    symlinkSync(real, linked, 'junction');
    const helper = new URL('./entry.ts', import.meta.url).href;
    writeFileSync(join(real, 'command.mjs'), `import { isEntryPoint } from ${JSON.stringify(helper)};
if (isEntryPoint(import.meta.url)) console.log('Command ran');
`);
    writeFileSync(join(dir, 'importer.mjs'), `import './linked/command.mjs';\n`);

    await expect(run(process.execPath, [join(linked, 'command.mjs')])).resolves.toMatchObject({ stdout: 'Command ran\n' });
    await expect(run(process.execPath, [join(dir, 'importer.mjs')])).resolves.toMatchObject({ stdout: '' });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.each([
  { name: 'absent', args: [] },
  { name: 'a nonexistent file', args: [fileURLToPath(new URL('./missing-entry-file.mjs', import.meta.url))] },
])('returns false when argv[1] is $name', ({ args }) => {
  const argv = process.argv;
  try {
    process.argv = [process.execPath, ...args];
    expect(isEntryPoint(import.meta.url)).toBe(false);
  } finally {
    process.argv = argv;
  }
});
