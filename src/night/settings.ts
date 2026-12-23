import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ConfigError, discordWebhookSetting, loadEnv, parseDiscordWebhook, parseEffort, parseHuntSettings, type Env, type HuntSettings } from '../config.js';
import { loadTarget } from '../scout/target.js';
import { repoFromTarget } from '../shipper/remote.js';
import { parseShipSettings } from '../shipper/settings.js';
import { parseModel, type PlanModels } from './limits.js';

function positive(value: string | undefined, name: string, fallback: number, integer = true) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+(?:\.\d+)?$/.test(value.trim()) || !Number.isFinite(n) || n <= 0 || (integer && !Number.isSafeInteger(n))) {
    throw new ConfigError(`${name} must be a positive ${integer ? 'integer' : 'number'}.`);
  }
  return n;
}

function duration(args: readonly string[], hours: string | undefined) {
  let ms = positive(hours, 'GS_NIGHT_HOURS', 6.5, false) * 3_600_000;
  if (args.length) {
    const [flag, value] = args;
    if (args.length !== 2 || flag !== '--for' || !value?.endsWith('m')) throw new ConfigError('Use npm run night -- --for <minutes>m.');
    ms = positive(value.slice(0, -1), '--for', 20, false) * 60_000;
  }
  if (ms < 1 || ms > 8.64e15 - Date.now()) throw new ConfigError('Night duration is out of range.');
  return Math.floor(ms);
}

// The Tirion executable on the operator's PATH is the trust anchor. Compare the
// executable itself, not its basename, version output, or self-reported identity.
function executable(command: string, cwd: string, path = process.env.PATH) {
  const suffix = process.platform === 'win32' && !/\.exe$/i.test(command) ? '.exe' : '';
  const candidates = /[/\\]/.test(command) ? [resolve(cwd, command + suffix)]
    : (path ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, command + suffix));
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return realpathSync(file);
    } catch { /* Try the next PATH entry. */ }
  }
}

/** A fallback that is already the Writer's or the Reviewer's model could never be used. */
function parseFallback(value: string | undefined, name: string, { writer, reviewer }: Pick<HuntSettings, 'writer' | 'reviewer'>) {
  const fallback = parseModel(value, name);
  for (const [setting, { model }] of [['GS_WRITER_MODEL', writer], ['GS_REVIEWER_MODEL', reviewer]] as const) {
    if (fallback?.model.toLowerCase() === model.toLowerCase()) throw new ConfigError(`${name} must differ from ${setting}.`);
  }
  return fallback;
}

export function parseNightSettings(env: Env, cwd: string, args: readonly string[] = []) {
  // An empty line in .env means "not set".
  const setting = (name: string) => env[name]?.trim() || undefined;
  const discordWebhook = parseDiscordWebhook(env[discordWebhookSetting]);
  const retryClosed = setting('GS_RETRY_CLOSED_PRS') ?? '0';
  if (retryClosed !== '0' && retryClosed !== '1') {
    throw new ConfigError('GS_RETRY_CLOSED_PRS must be 0 or 1.');
  }
  const hunt = parseHuntSettings(env, cwd);
  const rehearsalTarget = hunt.target.toLowerCase() === 'rehearsal';
  if (env.GS_SHIP?.trim() === 'github' && rehearsalTarget) throw new ConfigError('Rehearsal targets cannot ship to GitHub.');
  const trusted = executable('tirion', cwd);
  const configured = hunt.tirionBin === 'tirion' ? trusted : executable(hunt.tirionBin, cwd);
  const rehearsal = rehearsalTarget || (hunt.tirionBin !== 'tirion' && (!trusted || configured !== trusted));
  const target = loadTarget(cwd, hunt.target);
  const ship = parseShipSettings(env, cwd, target);
  if (ship.mode === 'github') {
    if (rehearsal || !trusted) throw new ConfigError('GitHub shipping requires the real Tirion on PATH, not a stand-in (GS_TIRION_BIN).');
    hunt.tirionBin = trusted;
  }
  if (ship.mode === 'github' && repoFromTarget(target.repo)?.toLowerCase() !== ship.repo.toLowerCase()) {
    throw new ConfigError('GS_SHIP_REPO must match the GitHub repository in the target file.');
  }
  const sonarProject = env.GS_SONAR_PROJECT?.trim() || target.sonarProject?.trim();
  if (hunt.writer.model.toLowerCase() === hunt.reviewer.model.toLowerCase()) throw new ConfigError('GS_REVIEWER_MODEL must differ from GS_WRITER_MODEL.');
  const writer = parseFallback(setting('GS_WRITER_FALLBACK'), 'GS_WRITER_FALLBACK', hunt);
  const reviewer = parseFallback(setting('GS_REVIEWER_FALLBACK'), 'GS_REVIEWER_FALLBACK', hunt);
  const plans: PlanModels = { writer: { primary: hunt.writer, ...(writer ? { fallback: writer } : {}) },
    reviewer: { primary: hunt.reviewer, ...(reviewer ? { fallback: reviewer } : {}) } };
  const reportModel = parseModel(setting('GS_REPORT_MODEL'), 'GS_REPORT_MODEL');
  const max = setting('GS_MAX_SURVIVORS');
  const reportEffort = parseEffort(env, 'GS_REPORT_EFFORT', 'high');
  return { hunt, ship, target, rehearsal, plans, reportModel, reportEffort, sonarProject, discordWebhook, stateDir: hunt.stateDir, name: hunt.target,
    retryClosedPRs: retryClosed === '1', duration: duration(args, setting('GS_NIGHT_HOURS')), roundSize: positive(setting('GS_ROUND'), 'GS_ROUND', 8),
    max: max === undefined ? null : positive(max, 'GS_MAX_SURVIVORS', 1) };
}

export function loadNightSettings(cwd: string, args?: readonly string[], options?: { phaseWorker: true }) {
  loadEnv('.env', cwd);
  const file = join(cwd, '.env');
  // This opt-in is specific to the crew folder, not the launching shell.
  const discordWebhook = existsSync(file) ? parseEnv(readFileSync(file, 'utf8'))[discordWebhookSetting] : undefined;
  // The parent has already prepared the copies; workers never need the source paths.
  return parseNightSettings({ ...process.env, [discordWebhookSetting]: discordWebhook,
    ...(options?.phaseWorker ? { GS_EARLIER_STATES: undefined } : {}) }, cwd, args);
}

export type NightSettings = ReturnType<typeof parseNightSettings>;

export const unattendedEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', CI: 'true', npm_config_yes: 'true' };
