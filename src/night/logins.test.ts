import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { chatgptSignOut } from './login.test-support.js';
import { checkLogins, claudeCredentialsPath } from './logins.js';

const time = (hour: number, minute = 0) => new Date(2026, 6, 11, hour, minute).getTime();
const start = time(5, 30);
const duration = time(7, 30) - start;
const chat = { profile: 'chatgpt', model: 'writer' };
const claude = { profile: 'claude-plan', model: 'reviewer' };
const fallback = { ...chat, model: 'fallback' };
const report = { profile: 'report', model: 'reporter' };
const home = join('fixture', 'home');
const file = claudeCredentialsPath(home);
const privateValue = 'not-a-real-credential';

function fixture(expiresAt: unknown = time(8, 15)) {
  const log = vi.fn<(message: string) => void>();
  const services = { now: vi.fn(() => start), health: vi.fn(() => Promise.resolve()),
    readFile: vi.fn(() => JSON.stringify({ anotherValue: privateValue, claudeAiOauth: { expiresAt, accessToken: privateValue } })) };
  return { ...services, log, run: (models = [chat, claude], launch: { duration: number } | { deadline: number } = { duration }) =>
    checkLogins(models, file, launch, services, log) };
}

describe('night login check', () => {
  it('checks every distinct pair and accepts expiry exactly 45 minutes after the end', async () => {
    const { run, health, readFile, log } = fixture();
    await run([chat, claude, fallback, { ...claude }, report, { ...chat }]);
    expect(health.mock.calls).toEqual([[chat], [claude], [fallback], [report]]);
    expect(readFile.mock.calls).toEqual([[file]]);
    expect(log.mock.calls).toEqual([['logins checked: chatgpt ok; claude-plan ok until 08:15; report ok']]);
  });

  it.each([[chat, 'tirion auth login chatgpt'], [claude, 'claude auth login']])('stops after two failures for %j', async (model, login) => {
    const { run, health, log } = fixture();
    health.mockRejectedValue(new Error('provider unavailable\ntry later'));
    await expect(run([model, report])).rejects.toThrow(`Login check failed for ${model.profile} (provider unavailable try later); run ${login}, then start again.`);
    expect(health.mock.calls).toEqual([[model], [model]]);
    expect(log).not.toHaveBeenCalled();
  });

  it('gives the ChatGPT login command without revealing the sign-in file', async () => {
    const { run, health, log } = fixture();
    health.mockRejectedValue(new Error(chatgptSignOut));
    await expect(run([chat, report])).rejects.toThrow('Login check failed for chatgpt (No ChatGPT sign-in at <sign-in file> · sign in again); run tirion auth login chatgpt, then start again.');
    expect(health.mock.calls).toEqual([[chat], [chat]]);
    expect(log).not.toHaveBeenCalled();
  });

  it('continues when a profile answers on the second try', async () => {
    const { run, health, log } = fixture();
    health.mockRejectedValueOnce(new Error('unavailable'));
    await run();
    expect(health.mock.calls).toEqual([[chat], [chat], [claude]]);
    expect(log).toHaveBeenCalledWith('logins checked: chatgpt ok; claude-plan ok until 08:15');
  });

  it.each([time(6, 48), time(8, 15) - 1])('rejects a short Claude login before sending any request', async (expiry) => {
    const { run, health, log } = fixture(expiry);
    const endsAt = expiry < time(7, 30) ? '06:48' : '08:14';
    await expect(run()).rejects.toThrow(`The Claude login ends at ${endsAt}. This run ends at about 07:30 and needs 45 spare minutes for shipping and the report. Run claude auth login, then start again.`);
    expect(health).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('accounts for time spent checking models before the shift starts', async () => {
    const { run, now, health } = fixture();
    now.mockReturnValueOnce(start).mockReturnValue(time(5, 31));
    await expect(run()).rejects.toThrow('This run ends at about 07:31');
    expect(health).toHaveBeenCalledTimes(2);
  });

  it.each(['unreadable', 'malformed', 'missing', 'not a number'])('warns and continues with %s credentials without leaking their contents', async (kind) => {
    const { run, health, readFile, log } = fixture('08:15');
    if (kind === 'unreadable') readFile.mockImplementation(() => { throw new Error(privateValue); });
    if (kind === 'malformed') readFile.mockReturnValue(`{"claudeAiOauth":${privateValue}`);
    if (kind === 'missing') readFile.mockReturnValue(JSON.stringify({ accessToken: privateValue }));
    await run();
    expect(log.mock.calls).toEqual([
      ['Could not read when the Claude login ends; signing in right before a long run is safest.'],
      ['logins checked: chatgpt ok; claude-plan ok'],
    ]);
    expect(health).toHaveBeenCalledTimes(2);
  });

  it('only warns and makes no calls when resuming with a short login', async () => {
    const { run, health, log, readFile } = fixture(time(6, 48));
    await run([chat, claude], { deadline: time(7, 30) });
    expect(log.mock.calls).toEqual([['Warning: The Claude login ends at 06:48. This run ends at about 07:30 and needs 45 spare minutes for shipping and the report. Continuing this shift; run claude auth login before your next run.']]);
    expect(readFile).toHaveBeenCalledOnce();
    expect(health).not.toHaveBeenCalled();
  });

  it('does not read credentials for other profiles', async () => {
    const { run, readFile, health, log } = fixture();
    await run([chat], { deadline: time(7, 30) });
    expect(readFile).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('uses the Claude home directory or configured override', () => {
    expect(file).toBe(join(home, '.claude', '.credentials.json'));
    expect(claudeCredentialsPath(home, 'custom')).toBe(join('custom', '.credentials.json'));
  });
});
