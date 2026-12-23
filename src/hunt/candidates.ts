import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { shortHash } from '../scout/batches.js';
import { commitPattern } from '../scout/setup.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';

type Candidate = Survivor & { key: string };
interface Summary { target?: string; sha?: string; survivors: Candidate[]; batchIds?: string[]; failedBatches?: { error: string }[] }

function legacyKey({ file, line, column, mutatorName, replacement }: Survivor): string {
  return `${file}:${String(line)}:${String(column)}:${mutatorName}:${shortHash(replacement)}`;
}

export function loadCandidates(stateDir: string, target?: string): Summary {
  const summary = JSON.parse(readFileSync(join(stateDir, 'survivors.json'), 'utf8')) as Summary;
  if (target !== undefined && summary.target !== undefined && summary.target !== target) {
    throw new Error(`survivors.json is for ${summary.target}, not ${target}. Run Scout for ${target}.`);
  }
  if (summary.sha !== undefined && !commitPattern.test(summary.sha)) throw new Error('Invalid Scout commit in survivors.json.');
  if (!Array.isArray(summary.survivors)) throw new Error('survivors.json must contain a survivors array.');
  for (const item of summary.survivors) {
    if (!item.file.startsWith('src/') || /[\\:,\r\n]/.test(item.file) || posix.normalize(item.file) !== item.file ||
        [item.line, item.column, item.endLine, item.endColumn].some((value) => !Number.isSafeInteger(value) || value < 1) ||
        item.endLine < item.line || (item.endLine === item.line && item.endColumn < item.column) ||
        (item.key !== survivorKey(item) && item.key !== legacyKey(item))) {
      throw new Error('Invalid survivor path, range, or key in survivors.json.');
    }
  }
  return summary;
}
