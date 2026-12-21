import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { debuglog } from 'node:util';

const debug = debuglog('graveyard-shift');

export function makeTempDir(prefix: string) {
  const path = mkdtempSync(prefix);
  return { path, async cleanup() {
    // Only remove this invocation's directory. A killed run may leave its own behind.
    try { await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); }
    catch (error) { debug('Could not remove temporary directory %s: %s', path, error); }
  } };
}
