import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTirionEnvNames } from '../config.js';
import { tirionEnvironment, type TirionRole } from '../crew.js';
import type { RepeatResult } from '../verifier/index.js';
import { closed, commandTimeout, CommandTimeout } from './processes.js';

export interface Command {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  tirionRole?: TirionRole;
  fullStdout?: boolean;
  /** Model calls (with a tirionRole) have their own limit instead. */
  timeoutMs?: number;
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
  timedOut?: true;
}

export interface CaptureRunner extends Runner {
  capture(command: Command): Promise<CommandResult>;
}

export function commandLockPath(stateDir: string): string {
  return join(stateDir, 'scout-command.sqlite');
}

export async function collect(child: ChildProcess, fullStdout: boolean, fullStderr: boolean): Promise<CommandResult> {
  let stdout = '';
  let stderr = '';
  const messages = new Set<unknown>();
  child.on('message', (message: unknown) => { messages.add(message); });
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (!fullStdout) stdout = stdout.slice(-65536);
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    if (!fullStderr) stderr = stderr.slice(-65536);
  });
  const { code, signal } = await closed(child);
  return { stdout, stderr, code, signal, ...(messages.has('tirion-cut-off') ? { cutOff: true } : {}),
    ...(messages.has('command-timed-out') ? { timedOut: true } : {}) };
}

export function createRunner(stateDir: string): CaptureRunner {
  async function launch({ command, args, cwd, env, tirionRole, fullStdout = false, timeoutMs = commandTimeout }: Command, fullOutput: boolean) {
    const worker = fileURLToPath(new URL(tirionRole ? '../tirion-worker.js' : './command-worker.js', import.meta.url));
    const extraEnv = tirionRole ? parseTirionEnvNames(process.env.GS_TIRION_ENV) : [];
    const workerArgs = tirionRole ? [tirionRole, command, extraEnv.join(','), ...args] : [command, ...args];
    const parentEnv = tirionRole ? { PATH: process.env.PATH, ...tirionEnvironment(process.env, extraEnv) }
      : { ...commandEnv(env), GS_COMMAND_TIMEOUT_MS: String(timeoutMs) };
    const result = await collect(startWorker(worker, cwd, workerArgs, parentEnv, true), fullStdout || fullOutput, fullOutput);
    if (result.timedOut) throw new CommandTimeout(command, timeoutMs);
    return result;
  }

  function startWorker(worker: string, cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, ipc = false) {
    return spawn(process.execPath, [worker, commandLockPath(stateDir), String(process.pid), ...args], {
      cwd, env,
      stdio: ['ignore', 'pipe', 'pipe', ipc ? 'ipc' : 'ignore'],
      // Unix workers can drain after owner death; on Windows keep them in the owner's process tree.
      detached: process.platform !== 'win32',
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
