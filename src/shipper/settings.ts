import { ConfigError, loadEnv, parseScoutSettings, type Env, type ScoutSettings } from '../config.js';
import { loadTarget, type Target } from '../scout/target.js';

export type LocalSettings = ScoutSettings & { mode: 'local' };
export type GithubSettings = ScoutSettings & { mode: 'github'; repo: string; token: string; sonarProject: string; sonarToken?: string };
export type ShipSettings = LocalSettings | GithubSettings;

export const repoPattern = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;

export function loadShipSettings(envFile = '.env', cwd = process.cwd()): ShipSettings {
  loadEnv(envFile, cwd);
  const { target } = parseScoutSettings(process.env, cwd);
  const needsTarget = process.env.GS_SHIP?.trim() === 'github' && (!process.env.GS_SHIP_REPO?.trim() || !process.env.GS_SONAR_PROJECT?.trim());
  const defaults = needsTarget ? loadTarget(cwd, target) : undefined;
  return parseShipSettings(process.env, cwd, defaults);
}

export function parseShipSettings(env: Env, cwd = process.cwd(), defaults?: Pick<Target, 'shipRepo' | 'sonarProject'>): ShipSettings {
  const common = parseScoutSettings(env, cwd);
  const mode = env.GS_SHIP?.trim() || 'local';
  if (mode === 'local') return { ...common, mode };
  if (mode !== 'github') throw new ConfigError('GS_SHIP must be local or github.');
  const repo = env.GS_SHIP_REPO?.trim() || defaults?.shipRepo?.trim();
  const token = env.GS_GITHUB_TOKEN?.trim();
  const sonarProject = env.GS_SONAR_PROJECT?.trim() || defaults?.sonarProject?.trim();
  const sonarToken = env.GS_SONAR_TOKEN?.trim();
  if (!repo || !repoPattern.test(repo) || /\/(?:\.|\.\.)$/.test(repo)) throw new ConfigError('GS_SHIP_REPO must be an owner/name.');
  if (!token || !/^[\x21-\x7e]+$/.test(token)) throw new ConfigError('Set GS_GITHUB_TOKEN to a GitHub token.');
  if (!sonarProject) throw new ConfigError('Set GS_SONAR_PROJECT to a SonarCloud project key.');
  if (sonarToken && !/^[\x21-\x7e]+$/.test(sonarToken)) throw new ConfigError('GS_SONAR_TOKEN must be a SonarCloud token.');
  return { ...common, mode, repo, token, sonarProject, ...(sonarToken ? { sonarToken } : {}) };
}
