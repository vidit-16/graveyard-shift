export const crew = {
  scout: { id: 'scout', job: 'Find mutations that survive the target tests.', touches: 'Scout checkout and survivor report' },
  writer: { id: 'writer', job: 'Propose a test or explain why not.', touches: 'The survivor’s sibling test file' },
  verifier: { id: 'verifier', job: 'Check the test against the original and mutated code.', touches: 'Writer checkout and test reports' },
  reviewer: { id: 'reviewer', job: 'Independently judge the test or claim.', touches: 'Read-only target checkout' },
  analyst: { id: 'analyst', job: 'Prioritize worthwhile survivors.', touches: 'Read-only survivor evidence' },
  shipper: { id: 'shipper', job: 'Deliver approved tests.', touches: 'Approved patches and delivery branches' },
  reporter: { id: 'reporter', job: 'Summarize the crew’s decisions.', touches: 'Run reports' },
} as const;

export type CrewRole = keyof typeof crew;

export const TIRION_TIMEOUT_SECONDS = 180;

const tirionEnvKeys = ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'USERNAME',
  'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'ProgramFiles', 'PATHEXT'] as const;

export function tirionEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of tirionEnvKeys) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export type TirionRole = 'writer' | 'reviewer';

export function isTirionRole(role: string | undefined): role is TirionRole {
  return role === crew.writer.id || role === crew.reviewer.id;
}
