import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig, loadHuntSettings, loadScoutSettings, parseConfig, parseScoutSettings, type Env } from './config.js';

const VARS = [
  'GS_WRITER_PROFILE',
  'GS_WRITER_MODEL',
  'GS_REVIEWER_PROFILE',
  'GS_REVIEWER_MODEL',
  'GS_EFFORT',
  'GS_BUG_EFFORT',
] as const;
const SCOUT_VARS = ['GS_STATE_DIR', 'GS_TARGET'] as const;

const validEnv: Env = {
  GS_WRITER_PROFILE: 'writer-profile',
  GS_WRITER_MODEL: 'writer-model',
  GS_REVIEWER_PROFILE: 'reviewer-profile',
  GS_REVIEWER_MODEL: 'reviewer-model',
  GS_EFFORT: 'high',
};

describe('parseConfig', () => {
  const cwd = resolve('/work');

  it('returns a typed config from valid settings', () => {
    expect(parseConfig(validEnv, cwd)).toEqual({
      stateDir: resolve(cwd, '.graveyard'),
      target: 'date-fns',
      writer: { profile: 'writer-profile', model: 'writer-model' },
      reviewer: { profile: 'reviewer-profile', model: 'reviewer-model' },
      effort: 'high',
    });
  });

  it('does not require a local target directory', () => {
    expect(parseConfig({ ...validEnv, GS_TARGET_DIR: 'obsolete' }, cwd)).not.toHaveProperty('targetDir');
  });

  it('trims whitespace from values', () => {
    const config = parseConfig({ ...validEnv, GS_WRITER_MODEL: '  spaced  ' }, cwd);
    expect(config.writer.model).toBe('spaced');
  });

  it('defaults effort to medium when unset or blank', () => {
    expect(parseConfig({ ...validEnv, GS_EFFORT: undefined }, cwd).effort).toBe('medium');
    expect(parseConfig({ ...validEnv, GS_EFFORT: '  ' }, cwd).effort).toBe('medium');
  });

  it('rejects an unknown effort level', () => {
    expect(() => parseConfig({ ...validEnv, GS_EFFORT: 'extreme' }, cwd)).toThrow(ConfigError);
    expect(() => parseConfig({ ...validEnv, GS_EFFORT: 'extreme' }, cwd)).toThrow(/GS_EFFORT/);
  });

  it.each(VARS.filter((name) => !name.endsWith('EFFORT')))('names %s when it is missing', (name) => {
    const env = { ...validEnv, [name]: undefined };
    expect(() => parseConfig(env, cwd)).toThrow(ConfigError);
    expect(() => parseConfig(env, cwd)).toThrow(`Missing required setting ${name}.`);
  });

  it('treats a blank value as missing', () => {
    expect(() => parseConfig({ ...validEnv, GS_REVIEWER_PROFILE: '   ' }, cwd)).toThrow(
      'Missing required setting GS_REVIEWER_PROFILE.',
    );
  });
});

describe('parseScoutSettings', () => {
  const cwd = resolve('/work');

  it('defaults blank Scout settings', () => {
    expect(parseScoutSettings({ GS_STATE_DIR: ' ', GS_TARGET: ' ' }, cwd)).toEqual({
      stateDir: resolve(cwd, '.graveyard'), target: 'date-fns',
    });
  });

  it('trims overrides and resolves the state directory relative to cwd', () => {
    expect(parseScoutSettings({ GS_STATE_DIR: ' ./state ', GS_TARGET: ' another-repo ' }, cwd)).toEqual({
      stateDir: resolve(cwd, 'state'), target: 'another-repo',
    });
    expect(parseScoutSettings({ GS_STATE_DIR: cwd }, '/elsewhere').stateDir).toBe(cwd);
  });

  it('rejects paths as target names', () => {
    expect(() => parseScoutSettings({ GS_TARGET: '../other' }, cwd)).toThrow(ConfigError);
  });
});

describe('loadConfig', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gs-config-'));
    for (const name of [...VARS, ...SCOUT_VARS, 'GS_TIRION_BIN', 'GS_TIRION_ENV']) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const name of [...VARS, ...SCOUT_VARS, 'GS_TIRION_BIN', 'GS_TIRION_ENV']) Reflect.deleteProperty(process.env, name);
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads settings from a file', () => {
    const lines = Object.entries(validEnv).map(([key, value]) => `${key}=${value ?? ''}`);
    writeFileSync(join(dir, 'settings.fixture'), lines.join('\n'));

    const config = loadConfig('settings.fixture', dir);
    expect(config.writer.profile).toBe('writer-profile');
    expect(config.effort).toBe('high');
  });

  it('uses process.env when no settings file exists', () => {
    for (const [key, value] of Object.entries(validEnv)) vi.stubEnv(key, value);

    expect(loadConfig('settings.fixture', dir).writer.profile).toBe('writer-profile');
  });

  it('loads Scout settings without requiring agent settings', () => {
    writeFileSync(join(dir, 'settings.fixture'), 'GS_STATE_DIR=state\nGS_TARGET=other\n');
    expect(loadScoutSettings('settings.fixture', dir)).toEqual({ stateDir: join(dir, 'state'), target: 'other' });
  });

  it('loads both models for Hunt and defaults possible bug effort and the binary', () => {
    for (const [key, value] of Object.entries(validEnv)) vi.stubEnv(key, value);
    expect(loadHuntSettings('settings.fixture', dir)).toEqual({ ...parseConfig(validEnv, dir), bugEffort: 'high', tirionBin: 'tirion' });
    vi.stubEnv('GS_TIRION_BIN', ' custom-tirion ');
    vi.stubEnv('GS_BUG_EFFORT', 'low');
    expect(loadHuntSettings('settings.fixture', dir)).toMatchObject({ tirionBin: 'custom-tirion', bugEffort: 'low' });
    vi.stubEnv('GS_BUG_EFFORT', 'extreme');
    expect(() => loadHuntSettings('settings.fixture', dir)).toThrow('GS_BUG_EFFORT');
  });

  it.each(['GITHUB_TOKEN', 'gh_token', 'Sonar_Token', 'gs_writer_model', 'GS_DISCORD_WEBHOOK', 'gs_discord_webhook', 'NpM_config_cache'])('refuses to start with blocked Tirion env name %s', (name) => {
    for (const [key, value] of Object.entries(validEnv)) vi.stubEnv(key, value);
    vi.stubEnv('GS_TIRION_ENV', ` ANTHROPIC_API_KEY, ${name} `);
    vi.stubEnv(name, 'do not print this');
    expect(() => loadHuntSettings('settings.fixture', dir)).toThrow(`GS_TIRION_ENV must not include ${name}`);
  });

  it('reports missing settings when nothing is configured', () => {
    expect(() => loadConfig('settings.fixture', dir)).toThrow('Missing required setting GS_WRITER_PROFILE.');
  });
});
