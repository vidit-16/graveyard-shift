import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ModelSettings {
  profile: string;
  model: string;
}

export interface Config {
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

/** Validates settings from the given environment and returns a typed config. */
export function parseConfig(env: Env, cwd: string = process.cwd()): Config {
  const effort = (env.GS_EFFORT?.trim() ?? '') || 'medium';
  if (!isEffort(effort)) {
    throw new ConfigError(`Invalid value for GS_EFFORT: "${effort}". Expected one of: ${EFFORT_LEVELS.join(', ')}.`);
  }

  return {
    targetDir: resolve(cwd, required(env, 'GS_TARGET_DIR')),
    writer: {
      profile: required(env, 'GS_WRITER_PROFILE'),
      model: required(env, 'GS_WRITER_MODEL'),
    },
    reviewer: {
      profile: required(env, 'GS_REVIEWER_PROFILE'),
      model: required(env, 'GS_REVIEWER_MODEL'),
    },
    effort,
  };
}

/** Loads `.env` (if present) into process.env, then validates and returns the config. */
export function loadConfig(envFile: string = '.env', cwd: string = process.cwd()): Config {
  const envPath = resolve(cwd, envFile);
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  return parseConfig(process.env, cwd);
}
