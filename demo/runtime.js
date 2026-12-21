import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv } from 'node:process';
import { pathToFileURL } from 'node:url';

// Keep build output and generated files in temp without copying dependencies or needing symlink privileges.
export function prepareRuntime(work) {
  const name = '@future-agi/omega-core';
  const dir = join(work, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  const exports = {};
  for (const subpath of ['.', './harness-os-contracts', './harness-os-runtime']) {
    const url = import.meta.resolve(name + subpath.slice(1));
    const file = subpath === '.' ? 'index.js' : `${subpath.slice(2)}.js`;
    writeFileSync(join(dir, file), `export * from ${JSON.stringify(url)};\n`);
    exports[subpath] = `./${file}`;
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', exports }));
  const compiler = join(work, 'node_modules', 'typescript');
  mkdirSync(compiler, { recursive: true });
  writeFileSync(join(compiler, 'package.json'), '{"type":"module","exports":"./index.js"}\n');
  writeFileSync(join(compiler, 'index.js'), `export { default } from ${JSON.stringify(import.meta.resolve('typescript'))};\n`);
  writeFileSync(join(work, 'package.json'), '{"type":"module"}\n');
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href && argv[2]) prepareRuntime(argv[2]);
