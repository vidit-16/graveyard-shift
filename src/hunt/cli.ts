import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadHuntSettings } from '../config.js';
import { HuntTempFailure, runHunt } from './index.js';
import { verdicts, type Outcome } from './results.js';

export function parseLimit(args: readonly string[]): number {
  if (args.length === 0) return 3;
  const [flag, value] = args;
  const limit = Number(value);
  if (args.length === 2 && flag === '--limit' && /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(limit)) return limit;
  throw new Error('Usage: npm run hunt -- --limit <positive integer>');
}

function printSummary(outcomes: readonly Outcome[], stateDir: string): void {
  const summary = verdicts.map((verdict) => `${String(outcomes.filter((item) => item.verdict === verdict).length)} ${verdict}`).join(', ');
  const older = outcomes.filter(({ verdict }) => verdict === 'possible-bug').length;
  console.log(`Hunt: ${summary}${older ? `, ${String(older)} not settled (older run)` : ''}. Results: ${join(stateDir, 'outcomes.jsonl')}`);
}

export async function main(args: readonly string[], cwd = process.cwd()): Promise<number> {
  try {
    const limit = parseLimit(args);
    const settings = loadHuntSettings('.env', cwd);
    try {
      const outcomes = await runHunt(cwd, settings, limit, undefined, (items) => {
        for (const { key, error } of items) console.error(`Unfinished: ${key} — ${error ?? 'not attempted'}`);
      });
      printSummary(outcomes, settings.stateDir);
      return 0;
    } catch (error) {
      if (error instanceof HuntTempFailure) printSummary(error.outcomes, settings.stateDir);
      throw error;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return error instanceof Error && 'exitCode' in error && error.exitCode === 75 ? 75 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
