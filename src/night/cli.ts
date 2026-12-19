import { oneLine } from '../scout/log.js';
import { runNight } from './index.js';
import { createServices } from './services.js';
import { parseNightSettings } from './settings.js';

try {
  const cwd = process.cwd();
  const settings = parseNightSettings(process.env, cwd, process.argv.slice(2));
  const status = await runNight({ ...settings, target: settings.name }, createServices(cwd, settings));
  if (status === 'already finished') console.log('This target already finished tonight.');
} catch (error) {
  const message = error instanceof Error && 'errcode' in error && error.errcode === 5
    ? 'This target is already running a night shift in this state directory.'
    : oneLine(error instanceof Error ? error.message : String(error));
  console.error(message);
  process.exitCode = 1;
}
