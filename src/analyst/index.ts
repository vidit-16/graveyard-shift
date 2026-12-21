import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { orderCandidates } from '../hunt/order.js';
import { counted } from '../scout/log.js';
import { gitRunner } from '../scout/setup.js';
import type { Runner } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import type { Fetch } from '../shipper/remote.js';
import { emptyMetrics, sonarMetrics, type SonarMetrics } from './sonar.js';

const weights = { complexity: 1, uncovered: 0.5, bug: 8, hotspot: 6, churn: 2, unexecuted: 5, strong: 5, other: 2, string: 0 };
const strong = new Set(['EqualityOperator', 'ConditionalExpression', 'LogicalOperator']);

export type Analysis = { target: string; sha: string; source: 'sonar-and-churn' | 'churn-and-mutation'; note: string;
  files: Record<string, { score: number; reason: string }>; survivors: Record<string, number> };

export function parseChurn(stdout: string) {
  const churn = new Map<string, number>();
  // Git emits name-only paths separated by NUL, with newlines separating commits.
  for (const raw of stdout.split('\0')) {
    const file = raw.trimStart().replaceAll('\\', '/');
    if (file) churn.set(file, (churn.get(file) ?? 0) + 1);
  }
  return churn;
}

function fileScore(changes: number, metrics?: SonarMetrics) {
  const churn = changes * weights.churn;
  if (!metrics) return { score: churn, reason: `changed ${String(changes)} times this year` };
  const { complexity, uncovered, bugs, hotspots } = metrics;
  return { score: churn + complexity * weights.complexity + (uncovered ?? 0) * weights.uncovered + bugs * weights.bug + hotspots * weights.hotspot,
    reason: `complexity ${String(complexity)}, changed ${String(changes)} times this year, ${String(bugs)} open bugs, ${String(hotspots)} open hotspots${uncovered === null ? ', no SonarQube coverage data' : `, ${String(uncovered)} uncovered lines in SonarQube`}` };
}

export function rank(target: string, sha: string, items: Survivor[], churn: Map<string, number>, sonar: Map<string, SonarMetrics> | null, note: string): Analysis {
  const files = new Map<string, ReturnType<typeof fileScore>>();
  const survivors = items.map((item) => {
    const file = files.get(item.file) ?? fileScore(churn.get(item.file) ?? 0, sonar ? sonar.get(item.file) ?? emptyMetrics() : undefined);
    files.set(item.file, file);
    const mutation = strong.has(item.mutatorName) ? weights.strong : item.mutatorName === 'StringLiteral' ? weights.string : weights.other;
    const noCoverage = sonar && item.status === 'NoCoverage' ? weights.unexecuted : 0;
    return [survivorKey(item), file.score + mutation + noCoverage] as const;
  });
  return { target, sha, source: sonar ? 'sonar-and-churn' : 'churn-and-mutation', note, files: Object.fromEntries(files), survivors: Object.fromEntries(survivors) };
}

export async function runAnalyst(options: { stateDir: string; target: string; sha: string; items: Survivor[]; packageDir: string;
  project?: string; rehearsal?: boolean; start: number; runner: Runner; log: (message: string) => void; fetcher?: Fetch }): Promise<Analysis> {
  const { stateDir, target, sha, items, packageDir, project, start, runner, log } = options;
  const notes: string[] = options.rehearsal ? ['Rehearsal.'] : [];
  const sonar = project ? await sonarMetrics(project, packageDir, options.fetcher ?? fetch).catch(() => null) : null;
  if (!sonar) notes.push(`${project ? 'Could not reach SonarQube or read its metrics' : 'No SonarQube project configured'}; ranked using Git churn and mutation kind only.`);

  const checkout = join(stateDir, 'work', target, 'scout', packageDir);
  const since = new Date(start);
  since.setUTCFullYear(since.getUTCFullYear() - 1);
  const stdout = await gitRunner(runner)(['log', `--since=${since.toISOString()}`, '--format=', '--name-only', '-z', '--relative', sha, '--', 'src'], checkout, true)
    .catch(() => { notes.push('Git churn unavailable; churn contributed no points.'); return ''; });
  const result = rank(target, sha, items, parseChurn(stdout), sonar?.metrics ?? null, '');
  if (sonar && project) {
    const { revision, metrics } = sonar;
    const analysis = revision ? `analysis of ${revision.slice(0, 12)}` : 'analysis commit unavailable';
    const mismatch = revision && !sha.toLowerCase().startsWith(revision.toLowerCase()) ? `; differs from Scout commit ${sha.slice(0, 12)}` : '';
    const first = orderCandidates(items.map((item) => ({ item, failures: 0, score: result.survivors[survivorKey(item)] ?? 0 })))[0]?.item.file;
    const { smells, bugs } = (first && metrics.get(first)) || emptyMetrics();
    notes.unshift(`ranked ${counted(items.length, 'survivor')} with SonarQube (${project}, ${analysis}${mismatch})${first ? `: first up ${first} (${counted(smells, 'code smell')}, ${counted(bugs, 'bug')})` : ''}.`);
  }
  result.note = notes.join(' ');
  const file = join(stateDir, 'analysis.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(result, null, 2) + '\n');
  renameSync(`${file}.tmp`, file);
  log(result.note);
  return result;
}

export function analysisScores(stateDir: string, target: string, sha: string) {
  try {
    const result = JSON.parse(readFileSync(join(stateDir, 'analysis.json'), 'utf8')) as Analysis;
    if (result.target === target && result.sha === sha) return result.survivors;
  } catch { /* Missing or unreadable analysis does not stop Hunt. */ }
  return {} as Record<string, number>;
}
