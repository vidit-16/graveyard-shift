import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runScout = vi.hoisted(() => vi.fn());
const loadScoutSettings = vi.hoisted(() => vi.fn());
vi.mock('./index.js', () => ({ runScout }));
vi.mock('../config.js', () => ({ loadScoutSettings }));

describe('Scout CLI', () => {
  const stateDir = join(process.cwd(), 'state');
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    exitCode = process.exitCode;
    vi.resetModules();
    loadScoutSettings.mockReset().mockReturnValue({ stateDir, target: 'date-fns' });
    runScout.mockReset();
  });
  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  it('prints the count and summary path', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    runScout.mockResolvedValue(3);
    await import('./cli.js');
    expect(runScout).toHaveBeenCalledWith(process.cwd(), { stateDir, target: 'date-fns' });
    expect(log).toHaveBeenCalledWith(`Scout found 3 survivors. Results: ${join(stateDir, 'survivors.json')}`);
    expect(process.exitCode).toBe(exitCode);
  });

  it.each([new Error('failed'), 'failed'])('prints a failure and exits nonzero for %s', async (failure) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runScout.mockRejectedValue(failure);
    await import('./cli.js');
    expect(error).toHaveBeenCalledWith('failed');
    expect(process.exitCode).toBe(1);
  });
});
