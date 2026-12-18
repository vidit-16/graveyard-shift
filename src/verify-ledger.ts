import { pathToFileURL } from 'node:url';
import { loadScoutSettings } from './config.js';
import { verifyLedger } from './ledger.js';

export function main(cwd = process.cwd()): number {
  try {
    const { count, latestHash } = verifyLedger(loadScoutSettings('.env', cwd).stateDir);
    console.log(`Proof ledger: ${String(count)} entries; latest hash: ${latestHash ?? 'none'}.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
