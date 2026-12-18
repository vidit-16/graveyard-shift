import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { resetPackage, type Git } from '../scout/git.js';
import type { Runner } from '../scout/runner.js';
import { gitRunner } from '../scout/setup.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { capturePassingTests, verify } from '../verifier/index.js';
import { testFileFor } from '../writer/index.js';

export type Proposal = { key: string; patch: string; claims: Survivor[]; source?: string };
export type Combined = { patch: string; claims: Survivor[]; accepted: string[]; dropped: { key: string; reason: string }[];
  baseline: string[]; evidence: string };

export function testDiff(git: Git, worktree: string, path: string): Promise<string> {
  return git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', path], worktree, true);
}

async function applyProposal(git: Git, worktree: string, path: string, file: string) {
  const stats = await git(['apply', '--numstat', '-z', '--', file], worktree, true);
  const [entry, end, ...rest] = stats.split('\0');
  if (!entry || end !== '' || rest.length !== 0 || entry.split('\t').slice(2).join('\t') !== path || !/^\d+\t\d+\t/.test(entry)) {
    throw new Error(`Expected a text patch to only ${path}.`);
  }
  await git(['apply', '--whitespace=nowarn', '--', file], worktree);
}

/** Check each prefix against the previous passing tests and all claims made by that prefix. */
export async function combine(runner: Runner, worktree: string, packagePath: string, testCommand: string,
  survivor: Survivor, proposals: readonly Proposal[]): Promise<Combined> {
  const git = gitRunner(runner);
  const packageDir = join(worktree, packagePath);
  const testPath = posix.join(packagePath.replaceAll('\\', '/'), testFileFor(survivor.file));
  const testFile = join(worktree, testPath);
  const dir = mkdtempSync(join(tmpdir(), 'gs-combine-'));
  try {
    await resetPackage(git, packageDir, true);
    if (!lstatSync(testFile, { throwIfNoEntry: false })?.isFile()) throw new Error(`Expected a regular test file at ${testPath}.`);
    const base = readFileSync(testFile, 'utf8');
    const baseFile = join(dir, 'base');
    const priorFile = join(dir, 'prior');
    const incomingFile = join(dir, 'incoming');
    const patchFile = join(dir, 'incoming.patch');
    writeFileSync(baseFile, base);
    const baseline = await capturePassingTests(runner, packageDir, testCommand, survivor);
    let passing = baseline;
    let prior = base;
    const result: Combined = { patch: '', claims: [], accepted: [], dropped: [], baseline, evidence: '' };
    for (const proposal of [...proposals].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
      await resetPackage(git, packageDir, true);
      writeFileSync(patchFile, proposal.patch);
      try {
        await applyProposal(git, worktree, testPath, patchFile);
        if (!lstatSync(testFile, { throwIfNoEntry: false })?.isFile()) throw new Error('Patch did not leave a regular test file.');
        if (result.accepted.length) {
          writeFileSync(priorFile, prior);
          writeFileSync(incomingFile, readFileSync(testFile));
          const union = await git(['merge-file', '--union', '--stdout', priorFile, baseFile, incomingFile], worktree, true);
          writeFileSync(testFile, union);
        }
      } catch (error) {
        result.dropped.push({ key: proposal.key, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const claims = [...new Map([...result.claims, ...proposal.claims].map((item) => [survivorKey(item), item])).values()];
      const [first, ...others] = claims;
      if (!first) throw new Error('A proposal must claim at least one survivor.');
      try {
        const verification = await verify(runner, packageDir, testCommand, first, join(dir, 'mutation.json'), passing, others, true);
        if (verification.verdict === 'rejected') {
          result.dropped.push({ key: proposal.key, reason: `${verification.failedCheck}: ${verification.evidence}` });
          continue;
        }
        const nextPassing = await capturePassingTests(runner, packageDir, testCommand, survivor);
        prior = readFileSync(testFile, 'utf8');
        passing = nextPassing;
        result.claims = claims;
        result.accepted.push(proposal.key);
        result.evidence = verification.evidence;
      } catch (error) {
        result.dropped.push({ key: proposal.key, reason: `Verifier could not complete: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    await resetPackage(git, packageDir, true);
    if (result.accepted.length) {
      writeFileSync(testFile, prior);
      result.patch = await testDiff(git, worktree, testPath);
    }
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function restoreCombined(git: Git, worktree: string, packagePath: string, patch: string) {
  await resetPackage(git, join(worktree, packagePath), true);
  if (!patch) return;
  const dir = mkdtempSync(join(tmpdir(), 'gs-restore-'));
  try {
    const file = join(dir, 'combined.patch');
    writeFileSync(file, patch);
    await git(['apply', '--whitespace=nowarn', '--', file], worktree);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
