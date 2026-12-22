import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from '@future-agi/omega-core';
import { parseTirionEnvNames } from './config.js';
import { crew, isTirionRole, tirionTimeout, tirionEnvironment } from './crew.js';
import { waitForLock } from './scout/lock.js';

const [lockPath, parentPid, role, command, extraEnv, ...args] = process.argv.slice(2);
if (!lockPath || !parentPid || !isTirionRole(role) || !command) throw new Error('Missing Tirion worker arguments.');
const release = await waitForLock(lockPath);
const spawn = childProcess.spawn;
try {
  // Omega's LocalSandbox uses the built-in spawn but exposes no windowsHide option.
  // Set it in this dedicated worker without bypassing Omega's command lifecycle or checks.
  if (process.platform === 'win32') {
    childProcess.spawn = ((file: string, args?: string[] | childProcess.SpawnOptions, options?: childProcess.SpawnOptions) => {
      if (args === undefined || Array.isArray(args)) return spawn(file, args ?? [], { ...options, windowsHide: true });
      return spawn(file, { ...args, windowsHide: true });
    }) as typeof spawn;
    syncBuiltinESMExports();
  }
  // The worker, not Hunt, owns the lock until Omega and its command have stopped.
  process.kill(Number(parentPid), 0);
  const cwd = process.cwd();
  const env = tirionEnvironment(process.env, parseTirionEnvNames(extraEnv));
  const sandbox = new LocalSandbox({ mode: 'local', root: cwd, inheritEnv: false, env,
    tempDirectory: 'shared', maxOutputBytes: 16 * 1024 * 1024 });
  try {
    const result = await new CommandSubagentRunner().run({
      profile: createShellSubagentProfile({ id: crew[role].id, description: crew[role].job, command, args, cwd,
        timeoutMs: (tirionTimeout(role) + 15) * 1000 }),
      task: crew[role].job, stdin: '', sandbox,
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    if (result.timedOut || result.cancelled) process.send?.('tirion-cut-off');
    process.exitCode = result.exitCode;
  } finally {
    await sandbox.dispose();
  }
} finally {
  if (process.platform === 'win32') {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  }
  release();
}
