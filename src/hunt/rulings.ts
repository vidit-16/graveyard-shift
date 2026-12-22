import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { EarlierRuling } from '../reviewer/index.js';
import { oneLine } from '../scout/log.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { loadCandidates } from './candidates.js';
import type { Attempt, Outcome } from './results.js';

type RecordedOutcome = Partial<Omit<Outcome, 'attempts'>> & {
  attempts?: (Partial<Pick<Attempt, 'review' | 'verification'>> | null)[];
};

function originalText({ originalLine, line, endLine, column, endColumn }: Survivor): string | undefined {
  if (typeof originalLine !== 'string') return;
  const lines = originalLine.split('\n');
  const first = lines[0] ?? '';
  const last = lines.at(-1) ?? '';
  if (lines.length !== endLine - line + 1 || column > first.length + 1 || endColumn > last.length + 1) return;
  return lines.length === 1 ? first.slice(column - 1, endColumn - 1)
    : [first.slice(column - 1), ...lines.slice(1, -1), last.slice(0, endColumn - 1)].join('\n');
}

function limited(text: string, max: number) {
  const line = oneLine(text);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function earlierRulings(stateDir: string, target: string, sha: string, survivor: Survivor,
  findSurvivor: (key: string) => Survivor | undefined, earlierCopies: readonly string[] = []): EarlierRuling[] {
  const text = originalText(survivor);
  const rulings: EarlierRuling[] = [];
  if (text === undefined) return rulings;
  collectRulings(stateDir, target, sha, survivor, text, findSurvivor, rulings);
  for (const copy of [...earlierCopies].reverse()) {
    if (rulings.length >= 3) break;
    if (!statSync(join(copy, 'outcomes.jsonl'), { throwIfNoEntry: false })?.isFile() ||
        !statSync(join(copy, 'survivors.json'), { throwIfNoEntry: false })?.isFile()) continue;
    const summary = loadCandidates(copy);
    if (summary.target !== undefined && summary.target !== target) continue;
    const byKey = new Map(summary.survivors.flatMap((item) => [[item.key, item] as const, [survivorKey(item), item] as const]));
    // Match outcomes to the copy's own Scout snapshot, not the commit being hunted.
    collectRulings(copy, target, summary.sha, survivor, text, (key) => byKey.get(key), rulings, 'earlier night');
  }
  return rulings;
}

function collectRulings(stateDir: string, target: string, sha: string | undefined, survivor: Survivor, text: string,
  findSurvivor: (key: string) => Survivor | undefined, rulings: EarlierRuling[], source?: EarlierRuling['source']) {
  const path = join(stateDir, 'outcomes.jsonl');
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return;
  // Outcomes are appended in completion order; attempts within an outcome are chronological.
  for (const line of readFileSync(path, 'utf8').trimEnd().split('\n').reverse()) {
    let outcome: RecordedOutcome | null;
    try { outcome = JSON.parse(line) as typeof outcome; } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (outcome?.target !== target || (sha !== undefined && outcome.sha !== sha) || typeof outcome.key !== 'string' || !Array.isArray(outcome.attempts)) continue;
    const prior = findSurvivor(outcome.key);
    if (!prior || prior.mutatorName !== survivor.mutatorName || prior.replacement !== survivor.replacement || originalText(prior) !== text) continue;
    const file = posix.parse(prior.file);
    const name = limited(file.name === 'index' ? posix.basename(file.dir) : file.name, 120);
    // Older outcomes can have only a top-level review. Attribute it to the last reviewable attempt.
    const legacy = outcome.attempts.some((attempt) => attempt?.review) ? undefined
      : outcome.attempts.findLast((attempt) => attempt && (attempt.verification === null || attempt.verification?.verdict === 'accepted'));
    for (const attempt of [...outcome.attempts].reverse()) {
      if (!attempt) continue;
      const review = attempt.review ?? (attempt === legacy ? outcome.review : undefined);
      if ((review?.decision !== 'approve' && review?.decision !== 'reject') || typeof review.reason !== 'string') continue;
      rulings.push({ function: name, kind: attempt.verification === null ? 'claim' : 'test', decision: review.decision,
        reason: limited(review.reason, 240), ...(source ? { source } : {}) });
      if (rulings.length === 3) return;
    }
  }
}
