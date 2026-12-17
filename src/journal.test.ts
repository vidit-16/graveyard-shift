import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { omegaDurableTaskStepIdempotencyKey, SqliteOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activity, openScoutJournal } from './journal.js';

const taskId = 'scout:test';
const epochId = 'fake-sha';

describe('SQLite Scout journal', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gs-journal-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('replays steps 1 and 2 after step 3 throws, then replays all three', async () => {
    const first = vi.fn(() => ({ result: 'first result' }));
    const second = vi.fn(() => ({ result: 'second result' }));
    const third = vi.fn(() => ({ result: 'third result' })).mockImplementationOnce(() => { throw new Error('crash'); });
    const steps = [activity('first', first), activity('second', second), activity('third', third)];
    const run = async () => {
      const journal = await openScoutJournal(dir, taskId, epochId);
      try { return await journal.run(steps); } finally { journal.close(); }
    };
    const failed = await run();
    expect(failed.status).toBe('failed');
    expect(failed.steps.at(-1)?.error).toContain('crash');
    const recovered = await run();
    expect(recovered.steps.map(({ replayed, result }) => [replayed, result])).toEqual([
      [true, 'first result'], [true, 'second result'], [false, 'third result'],
    ]);
    expect((await run()).steps.map(({ replayed }) => replayed)).toEqual([true, true, true]);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(2);
  });

  it('can immediately reclaim a started activity without waiting for the old lease to expire', async () => {
    const parked = await SqliteOmegaDurableTaskJournalStore.open(join(dir, 'journal.sqlite'));
    try {
      const stepId = 'stranded';
      await parked.save({ taskId, epochId, stepId, status: 'started', stepKind: 'activity',
        idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId }),
        metadata: { claim: { id: 'previous-process', at: new Date().toISOString(), leaseMs: 600_000 } },
      });
    } finally {
      parked.close();
    }
    const journal = await openScoutJournal(dir, taskId, epochId);
    try {
      const result = await journal.run([activity('stranded', () => ({ result: 42 }))]);
      expect(result.status).toBe('succeeded');
      expect(result.steps[0]?.result).toBe(42);
    } finally {
      journal.close();
    }
  });
});
