import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { waitForLock } from './lock.js';
import { closed, commandTimeout, CommandTimeout, stopTree } from './processes.js';

export function commandInvocation(command: string, args: string[], platform = process.platform, comSpec = process.env.ComSpec) {
  if (platform === 'win32' && (command === 'npx' || command === 'pnpm')) {
    // .cmd shims need cmd.exe; disable delayed expansion and refuse unquotable arguments.
    if (args.some((arg) => /["%\r\n]/.test(arg))) throw new Error('Unsupported character in Windows package command.');
    const script = [command + '.cmd', ...args.map((arg) => `"${arg}"`)].join(' ');
    return { file: comSpec ?? 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${script}"`], verbatim: true };
  }
  return { file: command, args, verbatim: false };
}

export async function withCommandLock<T>(lockPath: string, parentPid: string, run: () => Promise<T>): Promise<T> {
  const release = await waitForLock(lockPath);
  try {
    // A worker scheduled after its Scout was killed must not start a stale command after recovery.
    process.kill(Number(parentPid), 0);
    return await run();
  } finally {
    release();
  }
}

/** Run a command, and stop it with all its descendants when its time is up or this worker is told to stop. */
export async function runCommand<T>(command: string, args: readonly string[], timeoutMs: number, options: SpawnOptions,
  finish: (child: ChildProcess) => Promise<T>): Promise<T> {
  const { file, args: argv, verbatim } = commandInvocation(command, [...args]);
  const child = spawn(file, argv, { ...options, windowsHide: true, windowsVerbatimArguments: verbatim, detached: process.platform !== 'win32' });
  const stopped: { reason?: Error; done?: Promise<void> } = {};
  const stop = (reason: Error) => {
    stopped.reason ??= reason;
    stopped.done ??= stopTree(child, 30_000);
  };
  const onSignal = (signal: NodeJS.Signals) => { stop(new Error(`${command} interrupted by ${signal}`)); };
  const timer = setTimeout(() => { stop(new CommandTimeout(command, timeoutMs)); }, timeoutMs);
  child.once('exit', () => { clearTimeout(timer); });
  // SIGHUP: closing the terminal does not reach a detached command.
  process.on('SIGTERM', onSignal).on('SIGINT', onSignal).on('SIGHUP', onSignal);
  try {
    const result = await finish(child);
    await stopped.done;
    if (stopped.reason) throw stopped.reason;
    return result;
  } finally {
    clearTimeout(timer);
    process.off('SIGTERM', onSignal).off('SIGINT', onSignal).off('SIGHUP', onSignal);
  }
}

export async function runWorker([lockPath, parentPid, command, ...args]: string[], timeoutMs = commandTimeout): Promise<number> {
  if (!lockPath || !parentPid || !command) throw new Error('Missing Scout command worker arguments.');
  return withCommandLock(lockPath, parentPid, () => runCommand(command, args, timeoutMs, { stdio: 'inherit' }, async (child) => {
    const { code, signal } = await closed(child);
    if (signal) process.stderr.write(`Command interrupted by ${signal}\n`);
    return code ?? 1;
  }));
}
