import { execFile, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

const minute = 60_000;
export const commandTimeout = 15 * minute;
export const strykerTimeout = 60 * minute;
export const testTimeout = 10 * minute;

export class CommandTimeout extends Error {
  readonly minutes: number;

  constructor(command: string, timeoutMs: number) {
    const minutes = timeoutMs / minute;
    super(`${command} timed out after ${String(minutes)} minutes`);
    this.minutes = minutes;
  }
}

/** Stop a process and all its descendants. On Unix it must have been started with `detached`. */
export async function stopTree(child: ChildProcess, patienceMs = 2000): Promise<void> {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>((resolve) => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: patienceMs, env: {} }, () => { resolve(); });
    });
    if (child.exitCode === null) child.kill('SIGKILL');
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { /* The process group is already gone. */ }
  }
}

/** Wait for a process to end and its output to close, but not for a leftover grandchild that keeps the output open. */
export function closed(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    child.once('error', reject);
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    child.once('exit', (code, signal) => {
      timer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ code, signal });
      }, 10_000);
    });
  });
}
