import { afterEach, expect, it, vi } from 'vitest';

const { run, load, services } = vi.hoisted(() => ({ run: vi.fn(), load: vi.fn(), services: vi.fn() }));
vi.mock('./index.js', async (actual) => ({ ...await actual<typeof import('./index.js')>(), runNight: run }));
vi.mock('./settings.js', async (actual) => ({ ...await actual<typeof import('./settings.js')>(), loadNightSettings: load }));
vi.mock('./services.js', () => ({ createServices: services }));

afterEach(() => { vi.restoreAllMocks(); });

it.each(['finished', 'already finished', 'report unavailable', 'locked'] as const)('reports the %s status at the command boundary', async (status) => {
  vi.resetModules();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const options = { stateDir: 'state', duration: 20 * 60_000, roundSize: 2, max: null, rehearsal: false };
  const earlierStates = status === 'finished' ? ['older', 'recent'] : undefined;
  load.mockReturnValue({ ...options, hunt: { earlierStates }, name: 'demo', discordWebhook: 'fixture secret' });
  services.mockReturnValue({});
  if (status === 'locked') run.mockRejectedValue(Object.assign(new Error('locked database'), { errcode: 5 }));
  else run.mockResolvedValue(status);
  const exit = process.exitCode;
  const argv = process.argv;
  try {
    process.exitCode = undefined;
    process.argv = [process.execPath, 'cli.js', '--for', '20m'];
    await import('./cli.js');
    expect(load).toHaveBeenLastCalledWith(process.cwd(), ['--for', '20m']);
    expect(run).toHaveBeenLastCalledWith({ ...options, target: 'demo', ...(earlierStates ? { earlierStates } : {}) }, {});
    if (status === 'already finished') expect(log).toHaveBeenCalledWith('This target already finished tonight.');
    else expect(log).not.toHaveBeenCalled();
    if (status === 'report unavailable' || status === 'locked') {
      expect(error).toHaveBeenCalledWith(status === 'locked' ? 'A night shift is already running in this state directory.'
        : 'The shift ended, but the Reporter did not finish; see the night log.');
      expect(process.exitCode).toBe(1);
    } else {
      expect(error).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    }
  } finally {
    process.exitCode = exit;
    process.argv = argv;
  }
}, 30_000);
