import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from '../journal.js';
import { parseNightSettings } from '../night/settings.js';
import type { Command } from '../scout/runner.js';
import type { Shipment } from './facts.js';
import { survivorKey } from '../scout/survivors.js';
import { compareReports, measure, projectDemoScore } from './measure.js';

it('projects only confirmed kills of previously undetected scored mutants', () => {
  const file = 'src/sample/index.ts';
  const statuses = ['Killed', 'Timeout', 'Survived', 'NoCoverage', 'Survived', 'CompileError'];
  const mutants = statuses.map((status, i) => ({ status, replacement: String(i), mutatorName: 'Literal',
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }));
  const killed = [0, 2, 3, 3, 5, 9].map((i) => survivorKey({ file, line: 1, column: 1, endLine: 1, endColumn: 2,
    replacement: String(i), mutatorName: 'Literal' }));
  expect(projectDemoScore({ files: { [file]: { source: 'x', mutants } } }, killed)).toEqual({
    files: [file], before: { detected: 2, total: 5, percent: 40 }, after: { detected: 4, total: 5, percent: 80 }, error: null,
  });
  expect(mutants.map(({ status }) => status)).toEqual(statuses);
});

it('compares only matching mutants and ignores compile errors in the score', () => {
  const file = 'src/add/index.ts';
  const reports = (...mutants: { identity: string; status: string }[]) => new Map([[file, mutants]]);
  const before = reports({ identity: 'first', status: 'Timeout' }, { identity: 'second', status: 'NoCoverage' }, { identity: 'third', status: 'CompileError' });
  const after = reports({ identity: 'third', status: 'CompileError' }, { identity: 'second', status: 'Killed' }, { identity: 'first', status: 'Killed' });
  expect(compareReports([file], before, after)).toMatchObject({ before: { percent: 50, total: 2 }, after: { percent: 100, total: 2 } });
  expect(compareReports([file], before, new Map()).error).toContain('do not cover the same scored mutants');
  expect(compareReports([file], before, reports({ identity: 'first', status: 'Killed' })).error).toContain('do not cover the same scored mutants');
  const missing = compareReports([file], new Map(), after);
  expect(missing).toMatchObject({ before: null, after: null });
  expect(missing.error).toContain('do not cover the same scored mutants');
  expect(compareReports([file], reports({ identity: 'only', status: 'CompileError' })).before).toEqual({ total: 0, detected: 0, percent: null });
});

it('reruns the affected source files after applying the shipped tests together', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'gs-measure-'));
  const project = process.cwd();
  const settings = parseNightSettings({ GS_STATE_DIR: temp, GS_WRITER_PROFILE: 'p', GS_WRITER_MODEL: 'a',
    GS_REVIEWER_PROFILE: 'p', GS_REVIEWER_MODEL: 'b' }, project);
  const sha = 'a'.repeat(40);
  const sourceFile = 'src/add/index.ts';
  const testFile = 'pkgs/core/src/add/test.ts';
  const mutant = (status: string) => ({ status, mutatorName: 'EqualityOperator', replacement: 'y',
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } });
  const report = (status: string) => JSON.stringify({ files: { [sourceFile]: { source: 'x\n', mutants: [mutant(status)] } } });
  const patch = (name: string) => [`diff --git a/${testFile} b/${testFile}`, `--- a/${testFile}`, `+++ b/${testFile}`,
    '@@ -1 +1,2 @@', ' old', `+test ${name}`, ''].join('\n');
  const run = vi.fn((request: Command) => {
    const [cmd] = request.args;
    if (request.command === 'git' && cmd === 'clone') {
      const file = join(request.args.at(-1) ?? '', testFile);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'old\n');
    }
    if (request.command === 'git' && cmd === 'show') return Promise.resolve('old\n');
    if (request.command === 'git' && cmd === 'diff') return Promise.resolve(patch(request.args.includes('first') ? 'one' : 'two'));
    if (request.command === 'npx' && request.args.includes('stryker')) {
      expect(request.args.at(-1)).toBe(sourceFile);
      expect(readFileSync(join(request.cwd, 'src/add/test.ts'), 'utf8')).toBe('old\ntest one\ntest two\n');
      const file = request.env?.GS_STRYKER_REPORT;
      if (!file) throw new Error('Missing report destination.');
      writeFileSync(file, report('Killed'));
    }
    return Promise.resolve('');
  });
  try {
    const batch = 'batch:1:proof';
    const scout = await openScoutJournal(temp, 'scout:date-fns', sha);
    try { await scout.run([activity(batch, () => ({ result: [] }))]); } finally { scout.close(); }
    const baseline = join(temp, 'reports', 'date-fns', sha, 'batch-1-proof.json');
    mkdirSync(dirname(baseline), { recursive: true });
    writeFileSync(baseline, report('Survived'));
    const shipments: Shipment[] = ['first', 'second'].map((commit, index) => ({ base: sha, sha: commit, head: commit, file: sourceFile,
      pending: false, pr: { number: index + 1, url: `file:///fake/${commit}` }, dropped: [], survivors: [], gate: 'not-run' }));
    expect(await measure(project, settings, { run }, '2026-07-11', sha, [batch], shipments)).toEqual({
      files: [sourceFile], before: { percent: 0, total: 1, detected: 0 }, after: { percent: 100, total: 1, detected: 1 }, error: null,
    });
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
