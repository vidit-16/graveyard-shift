import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import console from 'node:console';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { prepareRuntime } from './runtime.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const modules = join(root, 'node_modules');
const recordings = join(root, 'demo', 'recordings');
const record = process.argv[2] === 'record';
const [major, minor] = process.versions.node.split('.').map(Number);
const tsc = join(modules, 'typescript', 'bin', 'tsc');
const missing = major < 22 || (major === 22 && minor < 18) ? 'Install Node.js 22.18 or newer, then run the demo again.'
  : ![tsc, join(modules, 'vitest', 'vitest.mjs'), join(modules, '@future-agi', 'omega-core', 'package.json')].every(existsSync)
    ? 'Run npm ci, then run the demo again.'
    : !record && !['scout.json', 'replies.json'].every((file) => existsSync(join(recordings, file)))
      ? 'Demo recordings are missing; ask the maintainer to run npm run demo:record.' : null;

if (missing) {
  console.error(missing);
  process.exitCode = 1;
} else {
  try {
    const work = mkdtempSync(join(tmpdir(), 'graveyard-demo-'));
    console.log(`Demo folder: <temp>/${basename(work)} (inside the OS temp folder)`);
    const dist = join(work, 'dist');
    prepareRuntime(work);
    const build = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--outDir', dist], { cwd: root, stdio: 'inherit' });
    if (build.error) throw build.error;
    if (build.status !== 0) process.exitCode = build.status ?? 1;
    else {
      const run = spawnSync(process.execPath, [join(dist, 'demo', 'main.js'), record ? 'record' : 'demo', root, work, recordings], { cwd: work, stdio: 'inherit' });
      if (run.error) throw run.error;
      process.exitCode = run.status ?? 1;
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.error(text.replaceAll(tmpdir(), '<temp>').replaceAll(root, '<repo>'));
    process.exitCode = 1;
  }
}
