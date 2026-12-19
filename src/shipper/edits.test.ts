import ts from 'typescript';
import { expect, it } from 'vitest';
import { applyEdits, patchEdits } from './edits.js';

const path = 'src/add/test.ts';
const base = ["import { describe, it } from 'vitest';", "describe('add', () => {", "  it('old', () => {", '    check(0);', '  });',
  "  it('other', () => {", '    check(3);', '  });', '});'];
const header = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
const edit = (hunks: string) => patchEdits(base, path, header + hunks);
const block = (title: string, n: number) => [`  it('${title}', () => {`, `    check(${String(n)});`, '  });'];
const insert = (at: number, lines: string[]) => `@@ -${String(at)},0 +${String(at + 1)},${String(lines.length)} @@\n${lines.map((line) => `+${line}\n`).join('')}`;

it('inserts complete blocks sharing their first and last lines and emits identical blocks once', () => {
  const first = ['  // regression', ...block('first', 1)];
  const second = ['  // regression', ...block('second', 2)];
  const edits = [...edit(insert(5, first)), ...edit(insert(5, second)), ...edit(insert(5, first))];
  const result = applyEdits(base, edits);
  expect(result).toEqual([...base.slice(0, 5), ...first, ...second, ...base.slice(5)]);
  expect(ts.transpileModule(result.join('\n'), { reportDiagnostics: true }).diagnostics).toEqual([]);
});

it('realigns a diff that starts with the previous test closing line before combining', () => {
  const first = block('first', 1);
  const second = block('second', 2);
  const shifted = [first[2] ?? '', ...first.slice(0, 2)];
  const result = applyEdits(base, [...edit(insert(4, shifted)), ...edit(insert(5, second))]);
  expect(result).toEqual([...base.slice(0, 5), ...first, ...second, ...base.slice(5)]);
});

it('keeps different insertion positions and unites overlapping import additions in file order', () => {
  const extend = (names: string, added: string) => `@@ -1 +1 @@\n-${base[0] ?? ''}\n+import { ${names} } from 'vitest';\n${added}`;
  const first = block('first', 1);
  const second = block('second', 2);
  const result = applyEdits(base, [...edit(extend('describe, expect, it', insert(5, first))),
    ...edit(extend('describe, afterEach, expect, it, vi', insert(8, second)))]);
  expect(result).toEqual(["import { describe, afterEach, expect, it, vi } from 'vitest';", ...base.slice(1, 5), ...first, ...base.slice(5, 8), ...second, ...base.slice(8)]);
});

it('sorts additions by code unit without reordering existing imports or changing brace whitespace', () => {
  const original = "import {\tz, a,\u00a0\t} from 'vitest';";
  const edits = ['lower', '_name', 'Upper'].flatMap((name) => patchEdits([original], path,
    `${header}@@ -1 +1 @@\n-${original}\n+import { z, ${name}, a } from 'vitest';\n`));
  expect(applyEdits([original], edits)).toEqual(["import {\tz, Upper, _name, lower, a,\u00a0\t} from 'vitest';"]);
});
