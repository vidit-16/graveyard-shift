import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLog, createNightLog, finishNightLog } from './log.js';

describe('Scout logs', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gs-log-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates distinct timestamped JSON line logs even if two runs start in the same millisecond', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    const first = createLog(dir);
    const second = createLog(dir);
    first('prepare', 'started', 0);
    first('prepare', 'finished', 10);
    second('prepare', 'replayed', 0);
    const runs = join(dir, 'runs');
    const files = readdirSync(runs).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    expect(files).toEqual(['2026-01-01T00-00-00.000Z-scout.log', '2026-01-01T00-00-00.001Z-scout.log']);
    const log = readFileSync(join(runs, files[0] ?? ''), 'utf8').trimEnd().split('\n');
    expect(log).toHaveLength(2);
    expect(log[1]).toContain('"step":"prepare","event":"finished","duration":10');
  });

  it('appends readable events to the same shift after local midnight', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15, 23, 59, 58).getTime());
    const first = createNightLog(dir);
    expect(first.resumed).toBe(false);
    first.write('writer', 'addBusinessDays line 54 -> test written', 38_000);
    now.mockReturnValue(new Date(2026, 0, 16, 0, 1, 2).getTime());
    const second = createNightLog(dir);
    expect(second.resumed).toBe(true);
    second.write('system', 'picked up again, 12 finished steps kept');
    const runs = join(dir, 'runs');
    expect(readdirSync(runs)).toEqual(['night-2026-01-15.log']);
    expect(readFileSync(join(runs, 'night-2026-01-15.log'), 'utf8').trimEnd().split('\n')).toEqual([
      expect.stringMatching(/night of 2026-01-15 \(UTC[+-]\d\d:\d\d\)/),
      '23:59:58  writer    addBusinessDays line 54 -> test written (38s)',
      '00:01:02  system    picked up again, 12 finished steps kept',
    ]);
  });

  it.each([true, false])('keeps events out of an existing opposite-mode night log (%s)', (rehearsal) => {
    const first = createNightLog(dir, '2026-01-15', 'demo', rehearsal);
    first.write('system', rehearsal ? 'Rehearsal fixture event' : 'Official event');
    const before = readFileSync(first.file, 'utf8');
    expect(() => { createNightLog(dir, first.date, 'demo', !rehearsal).write('system', 'wrong mode'); }).toThrow(/rehearsal/i);
    expect(readFileSync(first.file, 'utf8')).toBe(before);
  });

  it('replaces an unsealed success with one final failure line, even after a retry', () => {
    const night = createNightLog(dir, '2026-01-15');
    night.write('system', 'still working');
    const start = new Date(2026, 0, 15, 23, 0, 0).getTime();
    const end = start + 3_662_000;
    const counts = { judged: 84, approvedTests: 23, prs: 23, killed: 53 };
    finishNightLog(night.file, { reportName: 'report.html' }, start, end, counts);
    expect(readFileSync(night.file, 'utf8').trimEnd().split('\n').at(-1)).toBe(
      '00:01:02  system    Night over: report.html written; exit status 0; shift 23:00:00–00:01:02 local (1h 1m 2s); 84 survivors judged, 53 mutants killed, 23 tests approved, 23 PRs.');
    finishNightLog(night.file, { failure: 'disk write\nfailed' }, start, end, counts);
    finishNightLog(night.file, { failure: 'disk write failed' }, start, end + 5_000, counts);
    expect(readFileSync(night.file, 'utf8').trimEnd().split('\n').slice(1)).toEqual([
      expect.stringContaining('still working'),
      '00:01:02  system    Report failed: disk write failed; exit status 1; shift 23:00:00–00:01:02 local (1h 1m 2s); 84 survivors judged, 53 mutants killed, 23 tests approved, 23 PRs.',
    ]);
  });

  it('reports a blocked log directory', () => {
    writeFileSync(join(dir, 'runs'), 'not a directory');
    expect(() => createLog(dir)).toThrow();
  });
});
