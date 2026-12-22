import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Facts } from './facts.js';
import { isHtmlFilename, renderPage } from './page.js';

const usage = 'Usage: npm run report-page -- <report.json> [--newspaper <original.html>]';

export function renderSavedReport(input: string, original?: string): string {
  if (!input.endsWith('.json')) throw new Error(usage);
  const stem = input.slice(0, -'.json'.length);
  const output = `${stem}${original === undefined ? '' : '-newspaper'}.html`;
  if (original !== undefined && (!isHtmlFilename(original) || original.toLowerCase() === basename(output).toLowerCase())) {
    throw new Error('--newspaper requires a plain .html file name different from the output.');
  }
  const facts = JSON.parse(readFileSync(input, 'utf8')) as Facts;
  if (original === undefined) writeFileSync(output, renderPage(facts));
  else {
    // Replace the edition, not the target of a link at its output path.
    const staging = mkdtempSync(join(dirname(output), '.newspaper-'));
    const staged = join(staging, 'edition.html');
    try {
      writeFileSync(staged, renderPage(facts, { original, laidOutOn: Date.now() }));
      renameSync(staged, output);
    } finally { rmSync(staging, { recursive: true }); }
  }
  return output;
}

export function runReportPage(args: readonly string[]) {
  const [input, option, original] = args;
  if (!input || (args.length !== 1 && (args.length !== 3 || option !== '--newspaper' || !original))) throw new Error(usage);
  return renderSavedReport(input, original);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(runReportPage(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
