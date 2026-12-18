import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Command {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  omitEnvPrefix?: string;
  fullStdout?: boolean;
}

export interface Runner {
  run(command: Command): Promise<string>;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface CaptureRunner extends Runner {
  capture(command: Command): Promise<CommandResult>;
}

export function commandLockPath(stateDir: string): string {
  return join(stateDir, 'scout-command.sqlite');
}

function collect(child: ChildProcessByStdio<null, Readable, Readable>, fullStdout: boolean, fullStderr: boolean): Promise<CommandResult> {
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (!fullStdout) stdout = stdout.slice(-65536);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    if (!fullStderr) stderr = stderr.slice(-65536);
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => { resolve({ stdout, stderr, code, signal }); });
  });
}

export function createRunner(stateDir: string): CaptureRunner {
  const worker = fileURLToPath(new URL('./command-worker.js', import.meta.url));
  function launch({ command, args, cwd, env, omitEnvPrefix, fullStdout = false }: Command, fullOutput: boolean) {
    const inherited = { ...process.env, ...env };
    const prefix = omitEnvPrefix?.toLowerCase();
    const childEnv = prefix ? Object.fromEntries(Object.entries(inherited).filter(([key]) => !key.toLowerCase().startsWith(prefix))) : inherited;
    const child = spawn(process.execPath, [worker, commandLockPath(stateDir), String(process.pid), command, ...args], {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Let the worker finish a command if the owner alone is killed. Recovery waits for its lock.
      detached: process.platform !== 'win32',
    });
    return collect(child, fullStdout || fullOutput, fullOutput);
  }
  return {
    async run(request) {
      const { stdout, stderr, code, signal } = await launch(request, false);
      if (code === 0) return stdout;
      throw new Error(`${request.command} exited with ${signal ?? String(code)}: ${(stderr || stdout.slice(-65536)).trim()}`);
    },
    capture: (request) => launch(request, true),
  };
}
