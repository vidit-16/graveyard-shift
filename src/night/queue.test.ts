import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openScoutJournal, type ScoutJournal } from '../journal.js';
import type { Job } from './index.js';
import { roundQueue } from './queue.js';

let dir: string;
let journal: ScoutJournal;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gs-queue-'));
  journal = await openScoutJournal(dir, 'night-phase:demo', 'date');
});
afterEach(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });

const job = (round: number, limit = 3, max: number | null = null): Job => ({ phase: 'hunt', id: `hunt:${String(round)}`, limit,
  shift: { date: 'date', start: 0, deadline: 100, roundSize: 3, max } });
const controller = () => ({ history: [], pause: vi.fn(() => Promise.resolve()), wait: vi.fn(() => Promise.resolve()) });

it('requeues after untouched survivors and leaves a survivor unfinished after three timeouts', async () => {
  const plan = controller();
  for (const round of [1, 2, 3]) {
    const queue = await roundQueue(journal, job(round), () => 0, plan);
    expect(queue.eligible('a')).toBe(true);
    if (round > 1) expect(queue.priority('untouched')).toBeLessThan(queue.priority('a'));
    expect(await queue.admit('a')).toBe(true);
    await queue.onResult('a', 'timeout', 'timed out');
    expect(await queue.admit('a')).toBe(false);
    const reopened = await roundQueue(journal, job(round), () => 0, plan);
    expect(await reopened.admit('a')).toBe(false);
    expect(queue.started()).toBe(round === 1 ? 1 : 0);
  }
  const queue = await roundQueue(journal, job(4), () => 0, plan);
  expect(queue.eligible('a')).toBe(false);
  expect(await queue.admit('a')).toBe(false);
  expect(plan.pause).not.toHaveBeenCalled();
});

it('starts a provider pause on a third consecutive timeout on different survivors across rounds', async () => {
  const plan = controller();
  for (const [i, key] of ['a', 'b', 'c'].entries()) {
    const queue = await roundQueue(journal, job(i + 1), () => 0, plan);
    expect(await queue.admit(key)).toBe(true);
    await queue.onResult(key, 'timeout', 'timed out', 'reviewer', 'cancelled: exit 143');
  }
  expect(plan.pause).toHaveBeenCalledExactlyOnceWith('reviewer', 'three consecutive timeouts on different survivors: cancelled: exit 143',
    'hunt:3:survivor-result:c');
  expect(plan.wait).toHaveBeenCalledOnce();
});

it('allows only one later admission after a repeat request failure', async () => {
  const plan = controller();
  const first = await roundQueue(journal, job(1), () => 0, plan);
  expect(await first.admit('a')).toBe(true);
  await first.onResult('a', 'request', 'failed after health check');
  const second = await roundQueue(journal, job(2), () => 0, plan);
  expect(await second.admit('a')).toBe(true);
  await second.onResult('a', 'permission', 'Permission denied for shell');
  const third = await roundQueue(journal, job(3), () => 0, plan);
  expect(await third.admit('a')).toBe(false);
  expect(await third.admit('b')).toBe(true);
  expect(plan.pause).not.toHaveBeenCalled();
});

it('keeps technical retries eligible when the new-survivor budget is exhausted', async () => {
  const plan = controller();
  const first = await roundQueue(journal, job(1, 1, 1), () => 0, plan);
  expect(await first.admit('a')).toBe(true);
  await first.onResult('a', 'technical', 'checkout failed');
  const second = await roundQueue(journal, job(2, 0, 1), () => 0, plan);
  expect(second.eligible('b')).toBe(false);
  expect(await second.admit('a')).toBe(true);
  expect(second.started()).toBe(0);
  const resume = await roundQueue(journal, job(2, 0, 1), () => 0, plan);
  expect(resume.priority('a')).toBe(-1);
  expect(await resume.admit('a')).toBe(true);
});
