import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Command {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  fullStdout?: boolean;
}

export interface Runner {
  run(command: Command): Promise<string>;
}

export function commandLockPath(stateDir: string): string {
  return join(stateDir, 'scout-command.sqlite');
}

function capture(child: ChildProcessByStdio<null, Readable, Readable>, label: string, fullStdout: boolean): Promise<string> {
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (!fullStdout) stdout = stdout.slice(-65536);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-65536); });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${label} exited with ${signal ?? String(code)}: ${(stderr || stdout.slice(-65536)).trim()}`));
    });
  });
}

export function createRunner(stateDir: string): Runner {
  const worker = fileURLToPath(new URL('./command-worker.js', import.meta.url));
  return {
    run({ command, args, cwd, env, fullStdout = false }) {
      const child = spawn(process.execPath, [worker, commandLockPath(stateDir), String(process.pid), command, ...args], {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Let the worker finish a command if Scout alone is killed. The next run waits for its lock.
        detached: process.platform !== 'win32',
      });
      return capture(child, command, fullStdout);
    },
  };
}
