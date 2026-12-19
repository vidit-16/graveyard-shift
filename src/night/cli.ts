import { oneLine } from '../scout/log.js';
import { runNight } from './index.js';
import { createServices } from './services.js';
import { parseNightSettings } from './settings.js';

try {
  const cwd = process.cwd();
  const settings = parseNightSettings(process.env, cwd, process.argv.slice(2));
  const status = await runNight({ ...settings, target: settings.name }, createServices(cwd, settings));
  if (status === 'already finished') console.log('This target already finished tonight.');
  if (status === 'report unavailable') {
    console.error('The shift ended, but the Reporter did not finish; see the night log.');
    process.exitCode = 1;
  }
} catch (error) {
  const message = error instanceof Error && 'errcode' in error && error.errcode === 5
    ? 'A night shift is already running in this state directory.'
    : oneLine(error instanceof Error ? error.message : String(error));
  console.error(message);
  process.exitCode = 1;
}
