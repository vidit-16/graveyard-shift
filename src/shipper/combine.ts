import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { resetPackage, type Git } from '../scout/git.js';
import type { Runner } from '../scout/runner.js';
import { gitRunner } from '../scout/setup.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { makeTempDir } from '../temp-dir.js';
import { capturePassingTests, verify } from '../verifier/index.js';
import { testFileFor } from '../writer/index.js';
import { applyEdits, patchEdits, PatchProblem } from './edits.js';

export type Proposal = { key: string; patch: string; claims: Survivor[]; source?: string };
export type Combined = { patch: string; claims: Survivor[]; accepted: string[]; dropped: { key: string; reason: string }[];
  baseline: string[]; evidence: string; testCount?: number };

export function testDiff(git: Git, worktree: string, path: string): Promise<string> {
  return git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', path], worktree, true);
}

/** Check each prefix against the previous passing tests and all claims made by that prefix. */
export async function combine(runner: Runner, worktree: string, packagePath: string, testCommand: string,
  survivor: Survivor, proposals: readonly Proposal[]): Promise<Combined> {
  const git = gitRunner(runner);
  const packageDir = join(worktree, packagePath);
  const testPath = posix.join(packagePath.replaceAll('\\', '/'), testFileFor(survivor.file));
  const testFile = join(worktree, testPath);
  const dir = makeTempDir(join(tmpdir(), 'gs-combine-'));
  try {
    await resetPackage(git, worktree, packageDir, true);
    if (!lstatSync(testFile, { throwIfNoEntry: false })?.isFile()) throw new Error(`Expected a regular test file at ${testPath}.`);
    const original = readFileSync(testFile, 'utf8');
    const base = original.split(/\r?\n/);
    const trailing = original.endsWith('\n');
    if (trailing) base.pop();
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const baseline = await capturePassingTests(runner, packageDir, testCommand, survivor);
    let passing = baseline;
    let prior = original;
    const edits: ReturnType<typeof patchEdits> = [];
    const result: Combined = { patch: '', claims: [], accepted: [], dropped: [], baseline, evidence: '' };
    for (const proposal of [...proposals].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
      let incoming: typeof edits;
      let text: string;
      try {
        incoming = patchEdits(base, testPath, proposal.patch);
        const lines = applyEdits(base, [...edits, ...incoming]);
        if (trailing) lines.push('');
        text = lines.join(eol);
      } catch (error) {
        if (!(error instanceof PatchProblem)) throw error;
        result.dropped.push({ key: proposal.key, reason: error.message });
        continue;
      }
      await resetPackage(git, worktree, packageDir, true);
      writeFileSync(testFile, text);
      const claims = [...new Map([...result.claims, ...proposal.claims].map((item) => [survivorKey(item), item])).values()];
      const [first, ...others] = claims;
      if (!first) throw new Error('A proposal must claim at least one survivor.');
      // An identical block contributes no new test name, but can still prove another kill.
      let verifiedPassing: string[] | undefined;
      const verification = await verify(runner, packageDir, testCommand, first, join(dir.path, 'mutation.json'),
        text === prior ? baseline : passing, others, true, (names) => { verifiedPassing = names; });
      if (verification.verdict === 'rejected') {
        result.dropped.push({ key: proposal.key, reason: `${verification.failedCheck}: ${verification.evidence}` });
        continue;
      }
      passing = verifiedPassing ?? await capturePassingTests(runner, packageDir, testCommand, survivor);
      prior = text;
      edits.push(...incoming);
      result.claims = claims;
      result.accepted.push(proposal.key);
      result.evidence = verification.evidence;
    }
    await resetPackage(git, worktree, packageDir, true);
    result.testCount = passing.length - baseline.length;
    if (result.accepted.length) {
      writeFileSync(testFile, prior);
      result.patch = await testDiff(git, worktree, testPath);
    }
    return result;
  } finally {
    await dir.cleanup();
  }
}

export async function restoreCombined(git: Git, worktree: string, packagePath: string, patch: string) {
  await resetPackage(git, worktree, join(worktree, packagePath), true);
  if (!patch) return;
  const dir = makeTempDir(join(tmpdir(), 'gs-restore-'));
  try {
    const file = join(dir.path, 'combined.patch');
    writeFileSync(file, patch);
    await git(['apply', '--whitespace=nowarn', '--', file], worktree);
  } finally {
    await dir.cleanup();
  }
}
