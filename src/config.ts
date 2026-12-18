import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ModelSettings {
  profile: string;
  model: string;
}

export interface ScoutSettings {
  stateDir: string;
  target: string;
}

export interface HuntSettings extends ScoutSettings {
  writer: ModelSettings;
  effort: Effort;
  tirionBin: string;
}

export interface Config extends ScoutSettings {
  targetDir: string;
  writer: ModelSettings;
  reviewer: ModelSettings;
  effort: Effort;
}

export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ConfigError(`Missing required setting ${name}. Set it in your environment or in .env (see .env.example).`);
  }
  return value;
}

function isEffort(value: string): value is Effort {
  return (EFFORT_LEVELS as readonly string[]).includes(value);
}

function parseEffort(env: Env): Effort {
  const effort = (env.GS_EFFORT?.trim() ?? '') || 'medium';
  if (!isEffort(effort)) {
    throw new ConfigError(`Invalid value for GS_EFFORT: "${effort}". Expected one of: ${EFFORT_LEVELS.join(', ')}.`);
  }

  return effort;
}

function writerSettings(env: Env): ModelSettings {
  return { profile: required(env, 'GS_WRITER_PROFILE'), model: required(env, 'GS_WRITER_MODEL') };
}

/** Validates settings from the given environment and returns a typed config. */
export function parseConfig(env: Env, cwd: string = process.cwd()): Config {
  const effort = parseEffort(env);
  return {
    ...parseScoutSettings(env, cwd),
    targetDir: resolve(cwd, required(env, 'GS_TARGET_DIR')),
    writer: writerSettings(env),
    reviewer: {
      profile: required(env, 'GS_REVIEWER_PROFILE'),
      model: required(env, 'GS_REVIEWER_MODEL'),
    },
    effort,
  };
}

export function parseScoutSettings(env: Env, cwd: string = process.cwd()): ScoutSettings {
  const target = env.GS_TARGET?.trim() || 'date-fns';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(target)) {
    throw new ConfigError(`Invalid value for GS_TARGET: "${target}". Expected a target name.`);
  }
  return {
    stateDir: resolve(cwd, env.GS_STATE_DIR?.trim() || '.graveyard'),
    target,
  };
}

function loadEnv(envFile: string, cwd: string): void {
  const envPath = resolve(cwd, envFile);
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

/** Loads `.env` (if present) into process.env, then validates and returns the config. */
export function loadConfig(envFile: string = '.env', cwd: string = process.cwd()): Config {
  loadEnv(envFile, cwd);
  return parseConfig(process.env, cwd);
}

/** Scout does not need agent models or an existing local target directory. */
export function loadScoutSettings(envFile: string = '.env', cwd: string = process.cwd()): ScoutSettings {
  loadEnv(envFile, cwd);
  return parseScoutSettings(process.env, cwd);
}

export function loadHuntSettings(envFile = '.env', cwd = process.cwd()): HuntSettings {
  loadEnv(envFile, cwd);
  return {
    ...parseScoutSettings(process.env, cwd),
    writer: writerSettings(process.env),
    effort: parseEffort(process.env),
    tirionBin: process.env.GS_TIRION_BIN?.trim() || 'tirion',
  };
}
