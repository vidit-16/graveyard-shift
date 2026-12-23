import { nightStartError } from './index.js';
import { keepNightGoing } from './resume.js';
import { createServices } from './services.js';
import { loadNightSettings } from './settings.js';

try {
  const cwd = process.cwd();
  const settings = loadNightSettings(cwd, process.argv.slice(2));
  const { stateDir, name: target, duration, roundSize, max, rehearsal } = settings;
  const { earlierStates } = settings.hunt;
  const status = await keepNightGoing({ stateDir, target, duration, roundSize, max, rehearsal, ...(earlierStates ? { earlierStates } : {}) }, createServices(cwd, settings));
  if (status === 'already finished') console.log('This target already finished tonight.');
  if (status === 'report unavailable') {
    console.error('The shift ended, but the Reporter did not finish; see the night log.');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(nightStartError(error));
  process.exitCode = 1;
}
