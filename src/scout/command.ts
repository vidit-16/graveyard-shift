import { spawn } from 'node:child_process';
import { waitForLock } from './lock.js';

export function commandInvocation(command: string, args: string[], platform = process.platform, comSpec = process.env.ComSpec) {
  if (platform === 'win32' && (command === 'npx' || command === 'pnpm')) {
    // .cmd shims need cmd.exe; disable delayed expansion and refuse unquotable arguments.
    if (args.some((arg) => /["%\r\n]/.test(arg))) throw new Error('Unsupported character in Windows package command.');
    const script = [command + '.cmd', ...args.map((arg) => `"${arg}"`)].join(' ');
    return { file: comSpec ?? 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${script}"`], verbatim: true };
  }
  return { file: command, args, verbatim: false };
}

export async function runWorker([lockPath, parentPid, command, ...args]: string[]): Promise<number> {
  if (!lockPath || !parentPid || !command) throw new Error('Missing Scout command worker arguments.');
  const release = await waitForLock(lockPath);
  try {
    // A worker scheduled after its Scout was killed must not start a stale command after recovery.
    process.kill(Number(parentPid), 0);
    const invocation = commandInvocation(command, args);
    const child = spawn(invocation.file, invocation.args, { stdio: 'inherit', windowsVerbatimArguments: invocation.verbatim });
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => { resolve(code ?? 1); });
    });
  } finally {
    release();
  }
}
