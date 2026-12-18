import { runWorker } from './command.js';

process.exitCode = await runWorker(process.argv.slice(2));
