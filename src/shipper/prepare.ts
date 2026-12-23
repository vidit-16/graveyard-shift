import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCandidates } from '../hunt/index.js';
import { huntIdentity, type Outcome } from '../hunt/results.js';
import { activity, type ScoutJournal } from '../journal.js';
import { shipmentReferences } from '../ledger.js';
import { resetPackage } from '../scout/git.js';
import type { Runner } from '../scout/runner.js';
import { checkoutActivities, commitPattern, gitRunner, hasCheckout } from '../scout/setup.js';
import { survivorKey, survivorLabels } from '../scout/survivors.js';
import type { Target } from '../scout/target.js';
import type { Proposal } from './combine.js';
import { fileLabel, prTitle } from './delivery.js';

export const approvalId = (sha: string, identity: string) => `${sha}:${identity}`;

export const leftOutNote = (file: string) => `${fileLabel(file)} -> left out: an approved patch does not match its verified record`;

export function shipInputs(stateDir: string, target: string, destination: string, attempted: ReadonlySet<string>, prior?: { excluded: ReadonlySet<string>; closed: ReadonlySet<string> }) {
  const { sha, survivors } = loadCandidates(stateDir, target);
  if (!sha || !commitPattern.test(sha)) throw new Error('Run Scout with commit metadata before shipping.');
  const file = join(stateDir, 'outcomes.jsonl');
  const outcomes = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    .map((line) => JSON.parse(line) as Outcome).filter((item) => item.sha === sha && item.target === target) : [];
  const candidates = new Map(survivors.map((item) => [survivorKey(item), item]));
  // Outcomes are atomically appended in publication order. Select before opening any patch artifact.
  const approved = new Map(outcomes.filter(({ verdict }) => verdict === 'approved').map((outcome) => [outcome.key, outcome]));
  const shipped = new Set(shipmentReferences(stateDir, target, destination)
    .filter(({ url }) => !prior?.closed.has(url)).flatMap(({ survivors: keys }) => keys));
  if (prior) for (const key of prior.excluded) shipped.add(key);
  const groups = new Map<string, Proposal[]>();
  const leftOut = new Set<string>();
  for (const outcome of approved.values()) {
    const identity = huntIdentity(outcome.key, outcome.promptHash);
    if (shipped.has(outcome.key) || attempted.has(approvalId(sha, identity))) continue;
    const item = candidates.get(outcome.key);
    if (!item) throw new Error('Approved survivor is not in the Scout summary.');
    const name = encodeURIComponent(identity);
    const artifact = readFileSync(join(stateDir, 'approved', target, sha, `${name}.patch`), 'utf8');
    const separator = artifact.indexOf('\n\n');
    const patch = artifact.slice(separator + 2);
    const attempt = outcome.attempts.at(-1);
    if (!artifact.startsWith('Graveyard Shift: ') || separator === -1 || attempt?.review?.decision !== 'approve' ||
        attempt.verification?.verdict !== 'accepted' || createHash('sha256').update(patch).digest('hex') !== attempt.patchSha256) {
      // Each file ships from its own branch, so a damaged patch holds back only its own file.
      leftOut.add(item.file);
      continue;
    }
    const claims = [item, ...(attempt.verification.killed ?? []).flatMap((key) => {
      const sibling = candidates.get(key);
      return !shipped.has(key) && sibling?.file === item.file && outcomes.some((other) => other.key === key && other.verdict === 'covered' &&
        other.coveredBy === outcome.key && other.promptHash === outcome.promptHash) ? [sibling] : [];
    })];
    const proposals = groups.get(item.file) ?? [];
    proposals.push({ key: identity, patch, claims, source: `hunt:${target}/${sha}/decision:${identity}` });
    groups.set(item.file, proposals);
  }
  const files = [...groups].filter(([file]) => !leftOut.has(file)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, proposals]) => ({
    file, proposals, title: prTitle(file), repairTitle: `Address quality findings in the tests for ${fileLabel(file)}`,
  }));
  const labelFor = survivorLabels(survivors);
  const keys = new Set(files.flatMap(({ proposals }) => proposals.flatMap(({ claims }) => claims.map(survivorKey))));
  const labels = Object.fromEntries([...keys].map((key) => [key, labelFor(key)]));
  return { sha, files, labels, leftOut: [...leftOut] };
}

export async function prepareShipper(projectDir: string, stateDir: string, name: string, target: Target,
  sha: string, runner: Runner, journal: ScoutJournal, afterStep?: (id: string) => void) {
  const worktree = join(stateDir, 'work', name, 'shipper');
  const packageDir = join(worktree, target.packageDir);
  const git = gitRunner(runner);
  if (hasCheckout(worktree)) await resetPackage(git, worktree, packageDir, true);
  const setup = checkoutActivities(projectDir, worktree, packageDir, target, sha, git, runner, activity);
  for (const definition of setup) {
    const [step] = (await journal.run([definition])).steps;
    if (step?.status !== 'succeeded') throw new Error(`${definition.stepId}: ${step?.error ?? step?.status ?? 'missing journal result'}`);
    if (!step.replayed) afterStep?.(step.stepId);
  }
  if ((await git(['rev-parse', 'HEAD'], worktree)).trim() !== sha) {
    throw new Error('Shipper checkout is not at the scanned commit.');
  }
  return { worktree, packageDir, git };
}
