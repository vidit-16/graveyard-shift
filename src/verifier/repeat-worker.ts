import { spawn } from 'node:child_process';
import { commandInvocation, withCommandLock } from '../scout/command.js';
import { collect } from '../scout/runner.js';
import { repeatTests, TestInfrastructureError } from './index.js';

const [lock, parentPid, testCommand, testFile] = process.argv.slice(2);
if (!lock || !parentPid || !testCommand || !testFile) throw new Error('Missing repeat worker arguments.');

// An owner that died during the batch may have closed its side of the pipe.
process.stdout.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') throw error; });
const cwd = process.cwd();
const result = await withCommandLock(lock, parentPid, () => repeatTests({
  async run({ command, args }) {
    const { file, args: argv, verbatim } = commandInvocation(command, [...args]);
    const child = spawn(file, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: verbatim });
    const { stdout, stderr, code, signal } = await collect(child, false, false);
    if (code === 0) return stdout;
    const message = `${command} exited with ${signal ?? String(code)}: ${(stderr || stdout).trim()}`;
    if (signal || code !== 1) throw new TestInfrastructureError(message);
    throw new Error(message);
  },
}, cwd, testCommand, testFile));
process.stdout.write(JSON.stringify(result));
