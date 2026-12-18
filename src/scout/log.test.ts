import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLog } from './log.js';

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
    const files = readdirSync(runs).sort();
    expect(files).toEqual(['2026-01-01T00-00-00.000Z-scout.log', '2026-01-01T00-00-00.001Z-scout.log']);
    const log = readFileSync(join(runs, files[0] ?? ''), 'utf8').trimEnd().split('\n');
    expect(log).toHaveLength(2);
    expect(log[1]).toContain('"step":"prepare","event":"finished","duration":10');
  });

  it('reports a blocked log directory', () => {
    writeFileSync(join(dir, 'runs'), 'not a directory');
    expect(() => createLog(dir)).toThrow();
  });
});
