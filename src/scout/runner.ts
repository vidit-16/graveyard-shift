import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTirionEnvNames } from '../config.js';
import { tirionEnvironment, type TirionRole } from '../crew.js';
import type { RepeatResult } from '../verifier/index.js';

export interface Command {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  tirionRole?: TirionRole;
  fullStdout?: boolean;
}

export interface Runner {
  run(command: Command): Promise<string>;
  repeatTests?(cwd: string, testCommand: string, testFile: string): Promise<RepeatResult>;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  cutOff?: true;
}

export interface CaptureRunner extends Runner {
  capture(command: Command): Promise<CommandResult>;
}

export function commandLockPath(stateDir: string): string {
  return join(stateDir, 'scout-command.sqlite');
}

export function collect(child: ChildProcess, fullStdout: boolean, fullStderr: boolean): Promise<CommandResult> {
  let stdout = '';
  let stderr = '';
  let cutOff = false;
  child.on('message', (message: unknown) => { if (message === 'tirion-cut-off') cutOff = true; });
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (!fullStdout) stdout = stdout.slice(-65536);
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    if (!fullStderr) stderr = stderr.slice(-65536);
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => { resolve({ stdout, stderr, code, signal, ...(cutOff ? { cutOff: true } : {}) }); });
  });
}

export function createRunner(stateDir: string): CaptureRunner {
  function launch({ command, args, cwd, env, tirionRole, fullStdout = false }: Command, fullOutput: boolean) {
    const worker = fileURLToPath(new URL(tirionRole ? '../tirion-worker.js' : './command-worker.js', import.meta.url));
    const extraEnv = tirionRole ? parseTirionEnvNames(process.env.GS_TIRION_ENV) : [];
    const workerArgs = tirionRole ? [tirionRole, command, extraEnv.join(','), ...args] : [command, ...args];
    const parentEnv = tirionRole ? { PATH: process.env.PATH, ...tirionEnvironment(process.env, extraEnv) } : commandEnv(env);
    return collect(startWorker(worker, cwd, workerArgs, parentEnv, Boolean(tirionRole)), fullStdout || fullOutput, fullOutput);
  }

  function startWorker(worker: string, cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, ipc = false) {
    return spawn(process.execPath, [worker, commandLockPath(stateDir), String(process.pid), ...args], {
      cwd, env,
      stdio: ['ignore', 'pipe', 'pipe', ipc ? 'ipc' : 'ignore'],
      // Let the worker finish a command if the owner alone is killed. Recovery waits for its lock.
      detached: !ipc || process.platform !== 'win32',
      windowsHide: true,
    });
  }
  return {
    async run(request) {
      const { stdout, stderr, code, signal } = await launch(request, false);
      if (code === 0) return stdout;
      throw new Error(`${request.command} exited with ${signal ?? String(code)}: ${(stderr || stdout.slice(-65536)).trim()}`);
    },
    capture: (request) => launch(request, true),
    async repeatTests(cwd, testCommand, testFile) {
      const worker = fileURLToPath(new URL('../verifier/repeat-worker.js', import.meta.url));
      const { stdout, stderr, code, signal } = await collect(startWorker(worker, cwd, [testCommand, testFile], commandEnv()), true, false);
      if (code !== 0) throw new Error(`Repeat worker exited with ${signal ?? String(code)}: ${stderr.trim()}`);
      return JSON.parse(stdout) as RepeatResult;
    },
  };
}

function commandEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([key]) => !/^GS_(?:(?:GITHUB|SONAR)_TOKEN|DISCORD_WEBHOOK)$/i.test(key)));
}
