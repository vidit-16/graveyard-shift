import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createRunner } from '../scout/runner.js';
import { gitRunner } from '../scout/setup.js';
import type { Target } from '../scout/target.js';
import { sampleSources } from './paths.js';

export const name = 'sample-lib';
export const huntLimit = 6;

export function paths(root: string, work: string) {
  const stateDir = join(work, 'state');
  return { root, work, project: join(work, 'project'), stateDir, sample: join(work, name),
    scout: join(stateDir, 'work', name, 'scout'), modules: join(root, 'node_modules') };
}
export type Paths = ReturnType<typeof paths>;

export function isolate(work: string, replay: boolean) {
  const scratch = join(work, 'scratch');
  mkdirSync(scratch, { recursive: true });
  for (const key of Object.keys(process.env)) {
    const name = key.toUpperCase();
    if (name.startsWith('GIT_') || (replay && name.startsWith('GS_'))) Reflect.deleteProperty(process.env, key);
  }
  const gitConfig = join(work, 'empty.gitconfig');
  writeFileSync(gitConfig, '');
  Object.assign(process.env, { TMP: scratch, TEMP: scratch, TMPDIR: scratch, GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', CI: 'true' });
}

export async function prepare(p: Paths) {
  mkdirSync(p.stateDir, { recursive: true });
  mkdirSync(p.sample, { recursive: true });
  for (const item of ['.gitattributes', '.gitignore', 'package.json', 'src', 'vitest.config.js']) {
    cpSync(join(p.root, 'demo', name, item), join(p.sample, item), { recursive: true });
  }
  const git = gitRunner(createRunner(p.stateDir));
  await git(['-c', 'init.defaultBranch=main', 'init', '--quiet'], p.sample);
  await git(['config', '--local', 'core.autocrlf', 'false'], p.sample);
  await git(['add', '--', '.'], p.sample);
  await git(['-c', 'user.name=Graveyard Shift Demo', '-c', 'user.email=demo@example.invalid', 'commit', '--quiet', '-m', 'Add the sample library.'], p.sample);
  const targets = join(p.project, 'targets');
  const templates = join(p.project, 'templates');
  mkdirSync(targets, { recursive: true });
  cpSync(join(p.root, 'templates'), templates, { recursive: true });
  cpSync(join(p.root, 'demo', 'scout.config.js'), join(templates, 'stryker.gs.mjs.template'));
  const target: Target = { repo: p.sample, packageDir: '.', install: 'demo-link-tools', addStryker: 'demo-link-tools',
    mutate: [...sampleSources], testCommand: 'node ./node_modules/vitest/vitest.mjs run' };
  writeFileSync(join(targets, `${name}.json`), JSON.stringify(target));
  return (await git(['rev-parse', 'HEAD'], p.sample)).trim();
}

function strykerInstall(modules: string) {
  const stryker = join(modules, '@stryker-mutator', 'core');
  if (!existsSync(join(stryker, 'package.json')) || !existsSync(join(modules, '@stryker-mutator', 'vitest-runner', 'package.json'))) return;
  const { bin } = JSON.parse(readFileSync(join(stryker, 'package.json'), 'utf8')) as { bin: { stryker: string } };
  const resolve = createRequire(join(modules, 'package.json')).resolve;
  return { entry: join(stryker, bin.stryker), plugin: resolve('@stryker-mutator/vitest-runner') };
}

export async function recordingTools(p: Paths) {
  const installed = strykerInstall(p.modules);
  if (installed) return installed;
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Use npm run demo:record to install the recording tools.');
  const tooling = join(p.work, 'tooling');
  mkdirSync(tooling);
  writeFileSync(join(tooling, 'package.json'), '{"private":true}\n');
  const { version } = JSON.parse(readFileSync(join(p.modules, 'vitest', 'package.json'), 'utf8')) as { version: string };
  console.log('Installing Stryker in the temporary folder for recording.');
  await createRunner(p.stateDir).run({ command: process.execPath, cwd: tooling,
    args: [npm, 'install', '--no-audit', '--no-fund', `vitest@${version}`, '@stryker-mutator/core@10.1.1', '@stryker-mutator/vitest-runner@10.1.1'] });
  const result = strykerInstall(join(tooling, 'node_modules'));
  if (!result) throw new Error('The Stryker installation did not provide a recorder.');
  return result;
}