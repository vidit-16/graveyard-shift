import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeBatches, matchingFiles } from './batches.js';
import { loadTarget } from './target.js';

const files = Array.from({ length: 32 }, (_, index) => `src/${String(index).padStart(2, '0')}/index.ts`);

describe('mutation batches', () => {
  it('sorts paths and splits into stable batches of 15', () => {
    const batches = makeBatches([...files, 'src/00/index.ts'].reverse());
    expect(batches.map(({ files: group }) => group)).toEqual([files.slice(0, 15), files.slice(15, 30), files.slice(30)]);
    expect(batches).toEqual(makeBatches(files));
    batches.forEach(({ id }, index) => {
      expect(id).toMatch(new RegExp(`^batch:${String(index + 1)}:[0-9a-f]{12}$`));
    });
    expect(makeBatches([...files.slice(0, 31), 'src/99/index.ts']).map(({ id }) => id).slice(0, 2))
      .toEqual(batches.map(({ id }) => id).slice(0, 2));
    expect(makeBatches([...files.slice(0, 31), 'src/99/index.ts']).at(-1)?.id).not.toBe(batches.at(-1)?.id);
  });

  it('rejects a comma in a path and can return no batches', () => {
    expect(makeBatches([])).toEqual([]);
    expect(() => makeBatches(['src/a,b/index.ts'])).toThrow(/comma/);
  });

  it('matches the include and excludes throughout the requested package tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'gs-glob-'));
    try {
      const paths = ['src/a/index.ts', 'src/index.ts', 'src/a/helper.ts', 'src/locale/a/index.ts', 'src/fp/index.ts', 'src/_lib/a/index.ts', 'src/tp/a/index.ts'];
      for (const path of paths) {
        const file = join(root, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '');
      }
      mkdirSync(join(root, 'src', 'not-a-file', 'index.ts'), { recursive: true });
      expect(matchingFiles(root, loadTarget(process.cwd(), 'date-fns').mutate).sort())
        .toEqual(['src/a/index.ts', 'src/index.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
