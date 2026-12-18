import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Log = (step: string, event: string, duration: number, error?: string) => void;

export function createLog(projectDir: string, kind: 'scout' | 'hunt' = 'scout'): Log {
  const dir = join(projectDir, 'runs');
  mkdirSync(dir, { recursive: true });
  let timestamp = Date.now();
  for (;;) {
    const file = join(dir, `${new Date(timestamp).toISOString().replaceAll(':', '-')}-${kind}.log`);
    try {
      writeFileSync(file, '', { flag: 'wx' });
      return (step, event, duration, error) => {
        appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), step, event, duration, error }) + '\n');
      };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      timestamp++;
    }
  }
}
