import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Verification } from '../verifier/index.js';
import type { WriterResult } from '../writer/index.js';

export type Claim = { verdict: 'equivalent-claimed' | 'unrealistic-claimed'; explanation: string };
type WriterRejection = { verdict: 'rejected'; failedCheck: 'writer'; evidence: string };

export type Attempt = {
  number: number;
  writer: WriterResult;
} & ({ verification: Verification | WriterRejection } | { verification: null; claim: Claim });

export type Outcome = {
  key: string;
  target: string;
  sha: string;
  promptHash: string;
  attempts: Attempt[];
} & ({ verdict: 'accepted' | 'stubborn' } | Claim);

export function huntIdentity(key: string, promptHash: string): string {
  return `${key}:${promptHash}`;
}

function artifactKey(key: string): string {
  // Survivor identifiers contain colon and slash; keep them reversible in a single portable path component.
  return encodeURIComponent(key);
}

export function attemptDirectory(stateDir: string, key: string, number: number): string {
  return join(stateDir, 'attempts', artifactKey(key), String(number));
}

function atomicWrite(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export function publishOutcome(stateDir: string, outcome: Outcome, diff: string | undefined): void {
  if (diff !== undefined) {
    const accepted = outcome.attempts.at(-1);
    const metadata = { key: outcome.key, sha: outcome.sha, promptHash: outcome.promptHash, writer: accepted?.writer, verifier: accepted?.verification };
    const key = artifactKey(huntIdentity(outcome.key, outcome.promptHash));
    atomicWrite(join(stateDir, 'accepted', `${key}.patch`), `Graveyard Shift: ${JSON.stringify(metadata)}\n\n${diff}`);
  }
  const file = join(stateDir, 'outcomes.jsonl');
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const alreadyPublished = previous.trimEnd().split('\n').some((line) => {
    let record: Partial<Outcome> | null;
    try { record = JSON.parse(line) as Partial<Outcome> | null; } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    return record?.key === outcome.key && record.target === outcome.target &&
      record.sha === outcome.sha && record.promptHash === outcome.promptHash;
  });
  // Append logically but replace atomically so interruption can't leave a torn JSON line.
  if (!alreadyPublished) {
    const separator = previous !== '' && !previous.endsWith('\n') ? '\n' : '';
    atomicWrite(file, previous + separator + JSON.stringify(outcome) + '\n');
  }
}
