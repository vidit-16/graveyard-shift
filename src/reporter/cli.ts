import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Facts } from './facts.js';
import { renderPage } from './page.js';

export function renderSavedReport(input: string): string {
  if (!input.endsWith('.json')) throw new Error('Usage: npm run report-page -- <report.json>');
  const output = `${input.slice(0, -'.json'.length)}.html`;
  const facts = JSON.parse(readFileSync(input, 'utf8')) as Facts;
  writeFileSync(output, renderPage(facts));
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [input, ...extra] = process.argv.slice(2);
    if (!input || extra.length) throw new Error('Usage: npm run report-page -- <report.json>');
    console.log(renderSavedReport(input));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
