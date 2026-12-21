import { join } from 'node:path';
import type { ModelSettings } from '../config.js';
import { oneLine } from '../scout/log.js';
import { ModelInterruption, safeModelError } from '../tirion.js';

const grace = 45 * 60_000;
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const isClaudePlan = (profile: string) => profile.toLowerCase() === 'claude-plan';

type LoginServices = {
  now: () => number;
  readFile: (path: string) => string;
  health: (model: ModelSettings, previousStop?: string) => Promise<unknown>;
};

export type LoginLaunch = { duration: number } | { deadline: number };

export function claudeCredentialsPath(home: string, configDir?: string) {
  return join(configDir || join(home, '.claude'), '.credentials.json');
}

function readExpiry(path: string, readFile: LoginServices['readFile']): number | undefined {
  try {
    const expiry: unknown = (JSON.parse(readFile(path)) as { claudeAiOauth?: { expiresAt?: unknown } } | null)?.claudeAiOauth?.expiresAt;
    if (typeof expiry === 'number' && Number.isFinite(expiry) && Math.abs(expiry) <= 8.64e15) return expiry;
  } catch { /* Missing, unreadable, or malformed: never expose file contents or parse errors. */ }
  return undefined;
}

async function checkModel(model: ModelSettings, health: LoginServices['health'], log: (message: string) => void) {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (failure instanceof ModelInterruption && failure.kind === 'permission') {
        log(`health: retrying once after a permission stop: ${failure.message}`);
        await health(model, failure.message);
      } else await health(model);
      return;
    } catch (error) { failure = error; }
  }
  const detail = oneLine(safeModelError(failure instanceof Error ? failure.message : String(failure))) || 'no response';
  const reason = detail.length > 160 ? `${detail.slice(0, 159).trimEnd()}…` : detail;
  const login = /^claude(?:[-_]|$)/i.test(model.profile) ? 'claude auth login' : `tirion auth login ${model.profile}`;
  throw new Error(`Login check failed for ${model.profile} (${reason}); run ${login}, then start again.`);
}

export async function checkLogins(models: readonly ModelSettings[], credentialsPath: string, launch: LoginLaunch,
  { now, readFile, health }: LoginServices, log: (message: string) => void): Promise<void> {
  const profiles = new Set(models.map(({ profile }) => profile));
  const resuming = 'deadline' in launch;
  const claudePlan = [...profiles].some(isClaudePlan);
  const expiry = claudePlan ? readExpiry(credentialsPath, readFile) : undefined;
  if (claudePlan && expiry === undefined) log('Could not read when the Claude login ends; signing in right before a long run is safest.');
  const checkExpiry = () => {
    const current = now();
    const deadline = resuming ? launch.deadline : current + launch.duration;
    if (expiry === undefined || (expiry > current && expiry >= deadline + grace)) return;
    const timing = `The Claude login ends at ${clock.format(expiry)}. This run ends at about ${clock.format(deadline)} and needs 45 spare minutes for shipping and the report.`;
    if (resuming) log(`Warning: ${timing} Continuing this shift; run claude auth login before your next run.`);
    else throw new Error(`${timing} Run claude auth login, then start again.`);
  };
  // Avoid asking Claude to use a token we already know is too short.
  checkExpiry();
  if (resuming) return;
  const checked = new Set<string>();
  for (const model of models) {
    const key = JSON.stringify([model.profile, model.model]);
    if (checked.has(key)) continue;
    await checkModel(model, health, log);
    checked.add(key);
  }
  // The shift starts after the probes, so their elapsed time also counts against the token.
  checkExpiry();
  log(`logins checked: ${[...profiles].map((profile) => `${profile} ok${isClaudePlan(profile) && expiry !== undefined ? ` until ${clock.format(expiry)}` : ''}`).join('; ')}`);
}
