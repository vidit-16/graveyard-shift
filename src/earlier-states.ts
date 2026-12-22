import { copyFileSync, lstatSync, mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activity, journalRecords, openScoutJournal } from './journal.js';
import { ledgerPath, verifyLedger } from './ledger.js';

const files = ['proof-ledger.sqlite', 'proof-ledger.sqlite-wal', 'proof-ledger.sqlite-shm',
  'journal.sqlite', 'journal.sqlite-wal', 'journal.sqlite-shm', 'outcomes.jsonl', 'survivors.json'];

function checkLedger(dir: string) {
  const path = ledgerPath(dir);
  try {
    if (!lstatSync(path).isFile()) throw new Error('Expected a plain file.');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const check = db.prepare('PRAGMA integrity_check').get();
      if (check?.integrity_check !== 'ok') throw new Error(String(check?.integrity_check ?? 'No integrity result.'));
      // Check the schema before the writable ledger API has a chance to initialize it.
      db.prepare('SELECT payload_json FROM omega_promotion_ledger_entries LIMIT 0');
    } finally { db.close(); }
    verifyLedger(dir);
  } catch (error) {
    throw new Error(`Earlier state proof ledger failed its integrity check at ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function copyStates(stateDir: string, root: string, sources: readonly string[]) {
  const staged = mkdtempSync(join(stateDir, 'earlier.tmp-'));
  try {
    for (const [index, source] of sources.entries()) {
      const dir = join(staged, String(index + 1));
      mkdirSync(dir);
      for (const file of files) {
        const from = join(source, file);
        const entry = lstatSync(from, { throwIfNoEntry: false });
        if (!entry && file !== 'proof-ledger.sqlite') continue;
        if (!entry?.isFile()) throw new Error(`Expected a plain earlier state file at ${from}.`);
        copyFileSync(from, join(dir, file));
      }
      checkLedger(dir);
    }
    rmSync(root, { recursive: true, force: true });
    renameSync(staged, root);
  } finally { rmSync(staged, { recursive: true, force: true }); }
}

/** The Night owner lock serializes snapshot publication with both Night and standalone Hunt. */
export async function prepareEarlierStates(stateDir: string, sources: readonly string[] = []): Promise<string[]> {
  if (!sources.length) return [];
  const task = 'earlier-states';
  // Only the latest generation owns the numbered directories. If the ordered list changes,
  // allocate a new generation rather than replaying a checkpoint whose copies were replaced.
  const list = JSON.stringify(sources);
  const latest = (await journalRecords(stateDir, task)).reduce((last, { epochId }) => {
    const generation = Number(epochId.slice(0, epochId.indexOf(':')));
    return generation > last.generation ? { generation, epochId } : last;
  }, { generation: 0, epochId: '' });
  const epoch = latest.epochId.slice(latest.epochId.indexOf(':') + 1) === list
    ? latest.epochId : `${String(latest.generation + 1)}:${list}`;
  const root = join(stateDir, 'earlier');
  const copies = sources.map((_, index) => join(root, String(index + 1)));
  const journal = await openScoutJournal(stateDir, task, epoch);
  try {
    const [step] = (await journal.run([activity('copy', () => {
      copyStates(stateDir, root, sources);
      return { result: true };
    })])).steps;
    if (step?.status !== 'succeeded') throw new Error(`Could not copy earlier states: ${step?.error ?? 'missing journal result'}`);
    if (step.replayed) {
      for (const dir of [root, ...copies]) {
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Missing or unsafe earlier state copy at ${dir}.`);
      }
      for (const dir of copies) checkLedger(dir);
    }
    return copies;
  } finally { journal.close(); }
}
