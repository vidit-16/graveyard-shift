import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadHuntSettings } from '../config.js';
import { runHunt } from './index.js';

export function parseLimit(args: readonly string[]): number {
  if (args.length === 0) return 3;
  const [flag, value] = args;
  const limit = Number(value);
  if (args.length === 2 && flag === '--limit' && /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(limit)) return limit;
  throw new Error('Usage: npm run hunt -- --limit <positive integer>');
}

export async function main(args: readonly string[], cwd = process.cwd()): Promise<number> {
  try {
    const limit = parseLimit(args);
    const settings = loadHuntSettings('.env', cwd);
    const outcomes = await runHunt(cwd, settings, limit, undefined, (items) => {
      for (const { key, error } of items) console.error(`Unfinished: ${key} — ${error ?? 'not attempted'}`);
    });
    const counts = { accepted: 0, stubborn: 0, 'equivalent-claimed': 0, 'unrealistic-claimed': 0 };
    for (const { verdict } of outcomes) counts[verdict]++;
    const summary = Object.entries(counts).map(([verdict, count]) => `${String(count)} ${verdict}`).join(', ');
    console.log(`Hunt: ${summary}. Results: ${join(settings.stateDir, 'outcomes.jsonl')}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return error instanceof Error && 'exitCode' in error && error.exitCode === 75 ? 75 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
