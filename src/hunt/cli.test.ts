import { describe, expect, it, vi } from 'vitest';
import { main, parseLimit } from './cli.js';

const mocks = vi.hoisted(() => ({ loadHuntSettings: vi.fn(), runHunt: vi.fn() }));
vi.mock('../config.js', () => ({ loadHuntSettings: mocks.loadHuntSettings }));
vi.mock('./index.js', () => ({ runHunt: mocks.runHunt }));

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
      expect(print).toHaveBeenCalledWith(expect.stringContaining('1 approved, 1 equivalent, 2 unrealistic, 0 possible-bug, 1 stubborn, 0 rejected-by-reviewer, 0 disputed, 0 unreviewed'));
    } finally {
      print.mockRestore();
    }
  });

  it('returns tempfail for a Hunt error carrying exit code 75', async () => {
    const print = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.runHunt.mockRejectedValueOnce(Object.assign(new Error('three infrastructure failures'), { exitCode: 75 }));
      expect(await main([])).toBe(75);
    } finally {
      print.mockRestore();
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
