import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Facts } from './facts.js';
import { renderPage, type Variant } from './page.js';

const usage = 'Usage: npm run report-page -- <report.json> [--variant a|b]';

export function renderSavedReport(input: string, variant: Variant = 'b'): string {
  if (!input.endsWith('.json')) throw new Error(usage);
  const output = `${input.slice(0, -'.json'.length)}.html`;
  const facts = JSON.parse(readFileSync(input, 'utf8')) as Facts;
  writeFileSync(output, renderPage(facts, variant));
  return output;
}

export function runReportPage(args: readonly string[]) {
  const [input, flag, variant] = args;
  if (!input) throw new Error(usage);
  if (args.length === 1) return renderSavedReport(input);
  if (args.length !== 3 || flag !== '--variant' || (variant !== 'a' && variant !== 'b')) throw new Error(usage);
  return renderSavedReport(input, variant);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(runReportPage(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
