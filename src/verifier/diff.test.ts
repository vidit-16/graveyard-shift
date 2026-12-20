import { describe, expect, it } from 'vitest';
import { diffProblem } from './diff.js';

const addition = (line: string) => `@@ -1,0 +2 @@\n+${line}\n`;
const replacement = (before: string, after: string) => `@@ -1 +1 @@\n-${before}\n+${after}\n`;
const removal = 'The patch changes or removes an existing line (only extending an import is allowed).';
const suppression = 'The patch adds a test modifier, mock, or suppression.';

describe('diffProblem', () => {
  it('preserves a type-only default import and module braces while normalizing specifier whitespace', () => {
    const before = ' \timport type Default, \t{ type Foo\t as Bar, }from "./{types}" \t;\r';
    const after = ' \timport type Default, \t{ type Foo as Bar, Baz }from "./{types}" \t;\r';
    expect(diffProblem(replacement(before, after))).toBeUndefined();
    expect(diffProblem(replacement(before, after.replace('Default,', 'Default ,')))).toBe(removal);
    expect(diffProblem(replacement(before, after.replace(' \t;\r', ';\r')))).toBe(removal);
  });

  it.each([
    ['import { }', 'import { Name }', " from 'module'"],
    ['import type { Name }', 'import type { Name, type Extra }', " from 'module'"],
  ])('accepts extending %s', (before, after, suffix) => {
    expect(diffProblem(replacement(before + suffix, after + suffix))).toBeUndefined();
  });

  it.each([
    ['import { A, B }', 'import { B, A, C }', " from 'module'"],
    ['import { A }', 'import { A, { B } }', " from 'module'"],
    ['import { A }', 'import { A, not-an-identifier }', " from 'module'"],
    ['import { A }', 'import { A, B }', " from ''"],
    ['import { A }', 'import { A, B }', ' from \'module"'],
    ['import { A }', 'import { A, B }', " from 'mod\rule'"],
  ])('rejects replacing %s with %s (suffix %j)', (before, after, suffix) => {
    expect(diffProblem(replacement(before + suffix, after + suffix))).toBe(removal);
  });

  it.each([
    ' \t*\tBiOmE-IgNoRe reason', '\r  @ts-nocheck', '/* closed */ eslint-ignoreSuffix',
    'const marker = "//"; @ts-ignore', '// ignored\r/* c8\u2028ignore next */',
  ])('rejects a suppression directive in %j', (line) => {
    expect(diffProblem(addition(line))).toBe(suppression);
  });

  it.each([
    'const note = "eslint-disable";', '// no directive\r eslint-disable', '// no directive\u2028 @ts-ignore',
    '// no directive\u2029 biome-ignore', '// noteslint-disable', '// biome-ignored', ' ** @ts-ignore',
  ])('allows text without a matching suppression in %j', (line) => {
    expect(diffProblem(addition(line))).toBeUndefined();
  });

  it('does not let a full-context diff move an extended import across an existing line', () => {
    expect(diffProblem("@@ -1,2 +1,2 @@\n-import { A } from 'module'\n A();\n+import { A, B } from 'module'\n")).toBe(removal);
  });

  it('handles very long import and comment lines in under a second', () => {
    const padding = ' '.repeat(250_000);
    const before = `import { A } from 'module'${padding};`;
    const after = `import { A, B } from 'module'${padding};`;
    const comment = `// ${'ordinary text '.repeat(25_000)}@ts-ignore`;
    const started = performance.now();
    expect(diffProblem(replacement(before, after))).toBeUndefined();
    expect(diffProblem(addition(comment))).toBe(suppression);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
