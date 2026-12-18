import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from '@future-agi/omega-core';
import { crew, isTirionRole, TIRION_TIMEOUT_SECONDS, tirionEnvironment } from './crew.js';
import { waitForLock } from './scout/lock.js';

const [lockPath, parentPid, role, command, ...args] = process.argv.slice(2);
if (!lockPath || !parentPid || !isTirionRole(role) || !command) throw new Error('Missing Tirion worker arguments.');
const release = await waitForLock(lockPath);
try {
  // The worker, not Hunt, owns the lock until Omega and its command have stopped.
  process.kill(Number(parentPid), 0);
  const cwd = process.cwd();
  const sandbox = new LocalSandbox({ mode: 'local', root: cwd, inheritEnv: false, env: tirionEnvironment(process.env),
    tempDirectory: 'shared', maxOutputBytes: 16 * 1024 * 1024 });
  try {
    const result = await new CommandSubagentRunner().run({
      profile: createShellSubagentProfile({ id: crew[role].id, description: crew[role].job, command, args, cwd,
        timeoutMs: (TIRION_TIMEOUT_SECONDS + 15) * 1000 }),
      task: crew[role].job, stdin: '', sandbox,
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  } finally {
    await sandbox.dispose();
  }
} finally {
  release();
}
