import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { HuntSettings } from '../config.js';
import type { Command } from '../scout/runner.js';
import { reviewCall } from './index.js';

vi.mock('node:fs/promises', { spy: true });

it.each(['EPERM', 'EBUSY'])('reviews in a fresh directory when cleanup would fail with %s', async (code) => {
  const root = mkdtempSync(join(tmpdir(), 'gs-review-fixture-'));
  const orphan = mkdtempSync(join(tmpdir(), 'gs-review-'));
  const settings: HuntSettings = { stateDir: root, target: 'fixture', tirionBin: 'fake-tirion', effort: 'medium', bugEffort: 'high',
    writer: { profile: 'fake', model: 'writer' }, reviewer: { profile: 'fake', model: 'reviewer' } };
  let first = '';
  let second = '';
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const remove = vi.mocked(rm).mockImplementation((path, options) => {
    if (path === first || path === orphan) return Promise.reject(Object.assign(new Error('Permission denied'), { code }));
    return real.rm(path, options);
  });
  try {
    writeFileSync(join(root, 'source.ts'), 'clean checkout');
    writeFileSync(join(orphan, 'marker'), 'prior process');
    const runner = { capture: vi.fn(({ cwd }: Command) => {
      expect(readFileSync(join(cwd, 'source.ts'), 'utf8')).toBe('clean checkout');
      if (!first) {
        first = cwd;
        writeFileSync(join(cwd, 'source.ts'), 'partial review');
        return Promise.resolve({ stdout: '{"exit_classification":"permission_fail"}', stderr: '', code: 1, signal: null });
      }
      second = cwd;
      return Promise.resolve({ stdout: JSON.stringify({ outcome: { status: 'completed' },
        final_text: JSON.stringify({ decision: 'approve', reason: 'Looks good.' }) }), stderr: '', code: 0, signal: null });
    }) };
    const git = () => Promise.resolve(`100644 blob ${'a'.repeat(40)}\tsource.ts\0`);
    await expect(reviewCall(runner, git, settings, root, '.', join(root, 'output'), 'Review.', false))
      .resolves.toMatchObject({ decision: { decision: 'approve' }, error: null });
    expect(new Set([orphan, first, second]).size).toBe(3);
    expect(runner.capture).toHaveBeenCalledTimes(2);
    expect(runner.capture.mock.calls[0]?.[0].args[1]).toMatch(/^Review\.\n\nEverything you need is in this folder/);
    expect(runner.capture.mock.calls[1]?.[0].args[1]).toContain('Reminder: Permission denied (tool not reported).');
    expect(remove.mock.calls.map(([path]) => path)).toEqual([first, second]);
    expect(remove).toHaveBeenCalledWith(first, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    expect(readFileSync(join(first, 'source.ts'), 'utf8')).toBe('partial review');
    expect(readFileSync(join(orphan, 'marker'), 'utf8')).toBe('prior process');
    expect(existsSync(second)).toBe(false);
  } finally {
    remove.mockRestore();
    for (const dir of [first, second, orphan, root]) if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
