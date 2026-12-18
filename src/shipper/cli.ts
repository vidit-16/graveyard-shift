import { pathToFileURL } from 'node:url';
import { fileLabel } from './delivery.js';
import { runShip, ShipTempFailure, type ShipResult } from './index.js';
import { loadShipSettings } from './settings.js';

function printResults(results: ShipResult[]) {
  for (const result of results) {
    console.log(`${fileLabel(result.file)}: ${result.error ?? result.pr?.url ?? 'No patch shipped.'} (SonarQube: ${result.gate}).`);
    for (const { key, reason } of result.dropped) console.log(`  Dropped ${key}: ${reason}`);
  }
}

export async function main(cwd = process.cwd()): Promise<number> {
  try {
    const results = await runShip(cwd, loadShipSettings('.env', cwd));
    if (!results.length) console.log('No new approved tests to ship.');
    printResults(results);
    return results.some(({ error }) => error) ? 1 : 0;
  } catch (error) {
    if (error instanceof ShipTempFailure) printResults(error.results);
    console.error(error instanceof Error ? error.message : String(error));
    return error instanceof ShipTempFailure ? error.exitCode : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
