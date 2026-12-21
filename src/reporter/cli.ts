import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Facts } from './facts.js';
import { renderPage } from './page.js';

const usage = 'Usage: npm run report-page -- <report.json>';

export function renderSavedReport(input: string): string {
  if (!input.endsWith('.json')) throw new Error(usage);
  const output = `${input.slice(0, -'.json'.length)}.html`;
  const facts = JSON.parse(readFileSync(input, 'utf8')) as Facts;
  writeFileSync(output, renderPage(facts));
  return output;
}

export function runReportPage(args: readonly string[]) {
  const [input] = args;
  if (!input || args.length !== 1) throw new Error(usage);
  return renderSavedReport(input);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(runReportPage(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
