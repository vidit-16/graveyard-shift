import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

export const sampleSources = ['src/labels/index.ts', 'src/numbers/index.ts', 'src/strings/index.ts'] as const;
export const sampleTests = sampleSources.map((file) => file.replace('/index.ts', '/test.ts'));

export function demoRedactor(work: string, root: string) {
  const roots = [[work, '<demo>'], [root, '<repo>'], [tmpdir(), '<temp>'], [homedir(), '<home>']] as const;
  const replacements = roots.flatMap(([path, label]) => [...new Set([
    path, path.replaceAll('\\', '/'), path.replaceAll('/', '\\'), pathToFileURL(path).href,
  ].flatMap((spelling) => [spelling, JSON.stringify(spelling).slice(1, -1)]))].map((spelling) => ({ spelling, label })))
    .sort((a, b) => b.spelling.length - a.spelling.length);
  return (text: string) => replacements.reduce((result, { spelling, label }) => result.replaceAll(spelling, label), text);
}
