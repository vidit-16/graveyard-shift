import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';

/** SQLite releases the writer lock even when the process is killed. */
export function acquireLock(path: string): () => void {
  const db = new DatabaseSync(path);
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    throw error;
  }
  return () => { db.close(); };
}

export async function waitForLock(path: string): Promise<() => void> {
  for (;;) {
    try {
      return acquireLock(path);
    } catch (error) {
      // Node reports SQLite's primary result code on the Error as `errcode`.
      if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error;
      await setTimeout(250);
    }
  }
}
