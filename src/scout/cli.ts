import { join } from 'node:path';
import { loadScoutSettings } from '../config.js';
import { runScout } from './index.js';

try {
  const settings = loadScoutSettings();
  const count = await runScout(process.cwd(), settings);
  console.log(`Scout found ${String(count)} survivors. Results: ${join(settings.stateDir, 'survivors.json')}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
