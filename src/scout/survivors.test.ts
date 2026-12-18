import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseSurvivors, summarizeSurvivors, survivorKey } from './survivors.js';

const fixture = readFileSync(new URL('./fixtures/mutation.json', import.meta.url), 'utf8');

describe('mutation reports', () => {
  it('extracts just surviving and uncovered mutations with one-based locations and changed lines', () => {
    expect(parseSurvivors(fixture)).toEqual([
      {
        file: 'src/z/index.ts', status: 'Survived', line: 1, column: 12, endLine: 1, endColumn: 16,
        mutatorName: 'BooleanLiteral', replacement: 'false', originalLine: 'const ok = true;', mutatedLine: 'const ok = false;',
      },
      {
        file: 'src/z/index.ts', status: 'NoCoverage', line: 2, column: 13, endLine: 3, endColumn: 4,
        mutatorName: 'ArithmeticOperator', replacement: '0\n+ 1', originalLine: 'const sum = 2 +\n  3;', mutatedLine: 'const sum = 0\n+ 1;',
      },
      {
        file: 'src/a/index.ts', status: 'Survived', line: 1, column: 11, endLine: 2, endColumn: 4,
        mutatorName: 'ArithmeticOperator', replacement: '0', originalLine: 'const x = 1 +\n  2;', mutatedLine: 'const x = 0;',
      },
    ]);
  });

  it('sorts by file and location and keys by the replacement, not Stryker id', () => {
    const summary = summarizeSurvivors(parseSurvivors(fixture));
    expect(summary.map(({ key }) => key)).toEqual([
      'src/a/index.ts:1:11:2:4:ArithmeticOperator:5feceb66ffc8',
      'src/z/index.ts:1:12:1:16:BooleanLiteral:fcbcf165908d',
      expect.stringMatching(/^src\/z\/index\.ts:2:13:3:4:ArithmeticOperator:[0-9a-f]{12}$/),
    ]);
    expect(summarizeSurvivors(parseSurvivors(fixture.replace('"101"', '"201"')))).toEqual(summary);
    const survivor = summary[0];
    if (!survivor) throw new Error('Missing fixture survivor.');
    expect(survivorKey({ ...survivor, replacement: '1' })).not.toBe(survivor.key);
    expect(survivorKey({ ...survivor, endColumn: survivor.endColumn + 1 })).not.toBe(survivor.key);
    expect(survivorKey({ ...survivor, endLine: survivor.endLine + 1 })).not.toBe(survivor.key);
  });

  it('reports missing source lines instead of publishing incorrect survivor details', () => {
    expect(() => parseSurvivors(fixture.replace('"line": 3', '"line": 30'))).toThrow(/Missing source lines/);
  });
});
