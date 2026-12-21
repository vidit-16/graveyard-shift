import { resolve } from 'node:path';

export const crew = {
  scout: { id: 'scout', job: 'Find mutations that survive the target tests.', touches: 'Scout checkout and survivor report' },
  writer: { id: 'writer', job: 'Propose a test or explain why not.', touches: 'The survivor’s sibling test file' },
  verifier: { id: 'verifier', job: 'Check the test against the original and mutated code.', touches: 'Writer checkout and test reports' },
  reviewer: { id: 'reviewer', job: 'Independently judge the test or claim.', touches: 'Read-only target checkout' },
  analyst: { id: 'analyst', job: 'Prioritize worthwhile survivors.', touches: 'Read-only survivor evidence' },
  shipper: { id: 'shipper', job: 'Deliver approved tests.', touches: 'Approved patches and delivery branches' },
  health: { id: 'health', job: 'Check provider availability.', touches: 'No target files' },
  reporter: { id: 'reporter', job: 'Summarize the crew’s decisions.', touches: 'Run reports' },
} as const;

export type CrewRole = keyof typeof crew;

export const TIRION_TIMEOUT_SECONDS = 180;

const tirionEnvKeys = ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'USERNAME',
  'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'ProgramFiles', 'PATHEXT', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL',
  'TMPDIR', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

export function tirionEnvironment(source: NodeJS.ProcessEnv, extra: readonly string[]): Record<string, string> {
  return Object.fromEntries([...tirionEnvKeys, ...extra].flatMap((key) => {
    const value = source[key];
    if (key === 'CLAUDE_CONFIG_DIR') return value ? [[key, resolve(value)]] : [];
    return typeof value === 'string' ? [[key, value]] : [];
  }));
}

export type PlanRole = 'writer' | 'reviewer';
export type TirionRole = PlanRole | 'reporter' | 'health';
export const tirionTimeout = (role: TirionRole) => role === 'health' ? 15 : TIRION_TIMEOUT_SECONDS;

export function isTirionRole(role: string | undefined): role is TirionRole {
  return role === crew.writer.id || role === crew.reviewer.id || role === crew.reporter.id || role === crew.health.id;
}
