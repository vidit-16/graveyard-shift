import { isEntryPoint } from '../entry.js';
import { runCommand, withCommandLock } from '../scout/command.js';
import { testTimeout } from '../scout/processes.js';
import { collect } from '../scout/runner.js';
import { repeatTests, TestInfrastructureError } from './index.js';

export async function runRepeatWorker([lock, parentPid, testCommand, testFile]: readonly string[], cwd: string) {
  if (!lock || !parentPid || !testCommand || !testFile) throw new Error('Missing repeat worker arguments.');
  return withCommandLock(lock, parentPid, () => repeatTests({
    async run({ command, args, timeoutMs = testTimeout }) {
      const { stdout, stderr, code, signal } = await runCommand(command, args, timeoutMs, { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
        (child) => collect(child, false, false));
      if (code === 0) return stdout;
      const message = `${command} exited with ${signal ?? String(code)}: ${(stderr || stdout).trim()}`;
      if (signal || code !== 1) throw new TestInfrastructureError(message);
      throw new Error(message);
    },
  }, cwd, testCommand, testFile));
}

if (isEntryPoint(import.meta.url)) {
  // An owner that died during the batch may have closed its side of the pipe.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') throw error; });
  process.stdout.write(JSON.stringify(await runRepeatWorker(process.argv.slice(2), process.cwd())));
}
