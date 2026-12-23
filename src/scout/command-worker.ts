import { runWorker } from './command.js';
import { CommandTimeout } from './processes.js';

const timeoutMs = Number(process.env.GS_COMMAND_TIMEOUT_MS) || undefined;
delete process.env.GS_COMMAND_TIMEOUT_MS;
try { process.exitCode = await runWorker(process.argv.slice(2), timeoutMs); }
catch (error) {
  if (!(error instanceof CommandTimeout)) throw error;
  process.exitCode = 1;
  if (process.connected) process.send?.('command-timed-out');
}
