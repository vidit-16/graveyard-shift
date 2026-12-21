import { describe, expect, it, vi } from 'vitest';
import { main, parseLimit } from './cli.js';
import { HuntTempFailure } from './index.js';
import type { Outcome } from './results.js';

const mocks = vi.hoisted(() => ({ loadHuntSettings: vi.fn(), runHunt: vi.fn() }));
vi.mock('../config.js', () => ({ loadHuntSettings: mocks.loadHuntSettings }));
vi.mock('./index.js', async (original) => ({ ...await original<typeof import('./index.js')>(), runHunt: mocks.runHunt }));

describe('Hunt CLI', () => {
  it('defaults to three and accepts a positive integer override', () => {
    expect(parseLimit([])).toBe(3);
    expect(parseLimit(['--limit', '1'])).toBe(1);
  });

  it.each([['--limit'], ['--limit', '0'], ['--limit', '-1'], ['--limit', '1.5'], ['--limit', '9007199254740992'], ['--unknown']].map((args) => ({ args })))('rejects $args', ({ args }) => {
    expect(() => parseLimit(args)).toThrow('Usage: npm run hunt');
  });

  it('passes the requested limit to Hunt and prints final counts', async () => {
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const settings = { stateDir: 'state' };
      mocks.loadHuntSettings.mockReturnValue(settings);
      mocks.runHunt.mockResolvedValue([{ verdict: 'approved' }, { verdict: 'stubborn' },
        { verdict: 'equivalent' }, { verdict: 'unrealistic' }, { verdict: 'unrealistic' }]);
      expect(await main(['--limit', '2'], 'test-cwd')).toBe(0);
      expect(mocks.loadHuntSettings).toHaveBeenCalledWith('.env', 'test-cwd');
      expect(mocks.runHunt).toHaveBeenCalledWith('test-cwd', settings, 2, undefined, expect.any(Function));
      expect(print).toHaveBeenCalledWith(expect.stringContaining('1 approved, 0 covered, 1 equivalent, 2 unrealistic, 0 bug, 0 known-upstream, 0 not-a-bug, 0 needs-maintainer, 0 not-reproduced, 1 stubborn, 0 rejected-by-reviewer, 0 disputed, 0 unreviewed'));
    } finally {
      print.mockRestore();
    }
  });

  it('prints completed verdicts and unfinished errors even when Hunt stops with exit 75', async () => {
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome: Outcome = { key: 'finished', target: 'test', sha: 'sha', promptHash: 'hash',
      verdict: 'possible-bug', attempts: [], review: null };
    try {
      mocks.loadHuntSettings.mockReturnValue({ stateDir: 'state' });
      mocks.runHunt.mockImplementationOnce(async (...args: Parameters<typeof import('./index.js').runHunt>) => {
        await Promise.resolve();
        args[4]?.([{ key: 'failed', error: 'offline' }, { key: 'waiting' }]);
        throw new HuntTempFailure('three infrastructure failures', [outcome]);
      });
      expect(await main([])).toBe(75);
      expect(error).toHaveBeenCalledWith('Unfinished: failed — offline');
      expect(error).toHaveBeenCalledWith('Unfinished: waiting — not attempted');
      expect(print).toHaveBeenCalledWith(expect.stringContaining('1 not settled (older run)'));
    } finally {
      print.mockRestore();
      error.mockRestore();
    }
  });

  it('reports an invalid command with a nonzero result', async () => {
    const print = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['--limit', 'nope'])).toBe(1);
      expect(print).toHaveBeenCalledWith(expect.stringContaining('Usage: npm run hunt'));
    } finally {
      print.mockRestore();
    }
  });
});
