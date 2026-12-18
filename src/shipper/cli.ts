import { runShip } from './index.js';
import { parseShipSettings } from './settings.js';

async function main() {
  const cwd = process.cwd();
  const results = await runShip(cwd, parseShipSettings(process.env, cwd));
  if (!results.length) console.log('No approved tests to ship.');
  for (const result of results) {
    console.log(`${result.file}: ${result.error ?? result.pr?.url ?? 'No patch shipped.'} (SonarQube: ${result.gate}).`);
    for (const { key, reason } of result.dropped) console.log(`  Dropped ${key}: ${reason}`);
  }
  if (results.some(({ error }) => error)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
