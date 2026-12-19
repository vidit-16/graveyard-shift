import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Target {
  repo: string;
  packageDir: string;
  install: string;
  addStryker: string;
  mutate: string[];
  testCommand: string;
  shipRepo?: string;
  sonarProject?: string;
}

export function loadTarget(projectDir: string, name: string): Target {
  return JSON.parse(readFileSync(join(projectDir, 'targets', `${name}.json`), 'utf8')) as Target;
}
