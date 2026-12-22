import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const EFFORT_LEVELS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export type ModelSettings = {
  profile: string;
  model: string;
};

export interface ScoutSettings {
  stateDir: string;
  target: string;
}

export interface HuntSettings extends Config {
  bugEffort: Effort;
  tirionBin: string;
  earlierStates?: readonly string[];
  plan?: import('./tirion.js').PlanCall;
}

export interface Config extends ScoutSettings {
  writer: ModelSettings;
  reviewer: ModelSettings;
  effort: Effort;
}

export type Env = Record<string, string | undefined>;
export const discordWebhookSetting = 'GS_DISCORD_WEBHOOK';

export function parseDiscordWebhook(value: string | undefined): string | undefined {
  if (value === undefined) return;
  const webhook = value.trim();
  for (const host of ['discord.com', 'discordapp.com']) {
    const prefix = `https://${host}/api/webhooks/`;
    if (!webhook.startsWith(prefix)) continue;
    const [id, token, extra] = webhook.slice(prefix.length).split('/');
    if (id && token && extra === undefined && !/[^0-9]/.test(id) && !/[^A-Za-z0-9_-]/.test(token)) return webhook;
  }
  throw new ConfigError(`${discordWebhookSetting} must be a Discord HTTPS webhook URL.`);
}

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

export function parseEffort(env: Env, key = 'GS_EFFORT', fallback: Effort = 'medium'): Effort {
  const effort = env[key]?.trim() || fallback;
  if (!isEffort(effort)) {
    throw new ConfigError(`Invalid value for ${key}: "${effort}". Expected one of: ${EFFORT_LEVELS.join(', ')}.`);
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

export function loadEnv(envFile: string, cwd: string): void {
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

export function parseTirionEnvNames(list: string | undefined): string[] {
  const names = new Set(list?.split(',').map((name) => name.trim()).filter(Boolean));
  for (const name of names) {
    if (/[=\0]/.test(name)) throw new ConfigError('GS_TIRION_ENV must contain variable names, not assignments.');
    if (/^(?:(?:GITHUB_TOKEN|GH_TOKEN|SONAR_TOKEN)$|GS_|npm_)/i.test(name)) {
      throw new ConfigError(`GS_TIRION_ENV must not include ${name}.`);
    }
  }
  return [...names];
}

function canonicalStateDir(path: string): string {
  if (statSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonicalStateDir(parent), basename(path));
}

function inside(parent: string, path: string): boolean {
  const from = relative(parent, path);
  return !isAbsolute(from) && from !== '..' && !from.startsWith(`..${sep}`);
}

function earlierStateFolders(list: string | undefined, cwd: string, stateDir: string): string[] {
  const entries = (list ?? '').split(delimiter).map((entry) => entry.trim()).filter(Boolean);
  if (!entries.length) return [];
  const current = canonicalStateDir(stateDir);
  const folders: string[] = [];
  for (const entry of entries) {
    const path = resolve(cwd, entry);
    const message = `GS_EARLIER_STATES: ${path}`;
    let folder: string;
    try {
      folder = realpathSync(path);
      if (!statSync(folder).isDirectory()) throw new Error('Not a directory.');
    } catch { throw new ConfigError(`${message} is not an accessible folder.`); }
    if (inside(stateDir, path) || inside(current, folder)) throw new ConfigError(`${message} is the current state folder or inside it.`);
    if (folders.some((prior) => relative(prior, folder) === '')) throw new ConfigError(`${message} is listed twice.`);
    try {
      if (!lstatSync(join(folder, 'proof-ledger.sqlite')).isFile()) throw new Error('Not a regular file.');
    } catch { throw new ConfigError(`${message} must contain a plain proof-ledger.sqlite file.`); }
    folders.push(folder);
  }
  return folders;
}

export function parseHuntSettings(env: Env, cwd = process.cwd()): HuntSettings {
  parseTirionEnvNames(env.GS_TIRION_ENV);
  const config = parseConfig(env, cwd);
  const earlierStates = earlierStateFolders(env.GS_EARLIER_STATES, cwd, config.stateDir);
  return {
    ...config,
    ...(earlierStates.length ? { earlierStates } : {}),
    bugEffort: parseEffort(env, 'GS_BUG_EFFORT', 'high'),
    tirionBin: env.GS_TIRION_BIN?.trim() || 'tirion',
  };
}

export function loadHuntSettings(envFile = '.env', cwd = process.cwd()): HuntSettings {
  loadEnv(envFile, cwd);
  return parseHuntSettings(process.env, cwd);
}
