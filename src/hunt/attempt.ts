import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import type { Role } from '../scout/log.js';
import { capturePassingTests, verify } from '../verifier/index.js';
import { testFileFor, writeTest } from '../writer/index.js';
import type { Attempt, Claim } from './results.js';

export type JournaledAttempt = { attempt: Attempt; diff: string | null };

async function snapshot(git: Git, packageDir: string): Promise<string> {
  const tracked = await git(['diff', '--no-ext-diff', '--binary', 'HEAD', '--'], packageDir, true);
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=normal'], packageDir, true);
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z'], packageDir, true);
  // Setup already changed the checkout (dependencies and configs). Compare against that baseline,
  // including the contents of generated untracked files in the Writer's package.
  const contents = untracked.split('\0').filter(Boolean).map((path) => {
    const file = join(packageDir, path);
    const stat = lstatSync(file);
    const hash = createHash('sha256');
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    if (stat.isFile()) hash.update(readFileSync(file));
    return [path, stat.mode, hash.digest('hex')];
  });
  return JSON.stringify([tracked, status, contents]);
}

function readClaim(answer: string | null): Claim | undefined {
  const match = /^(EQUIVALENT|UNREALISTIC):\s*(\S[\s\S]*)$/.exec(answer?.trim() ?? '');
  if (!match?.[2]) return undefined;
  return { verdict: match[1] === 'EQUIVALENT' ? 'equivalent-claimed' : 'unrealistic-claimed', explanation: match[2] };
}

export async function runAttempt(runner: CaptureRunner, git: Git, settings: HuntSettings, packageDir: string,
  testCommand: string, survivor: Survivor, number: number, attemptDir: string, prompt: string,
  log: (role: Role, event: string, duration: number, error?: string) => void): Promise<JournaledAttempt> {
  const timed = async <T>(role: Role, action: () => Promise<T>, outcome: (result: T) => string): Promise<T> => {
    const start = Date.now();
    log(role, 'started', 0);
    try {
      const result = await action();
      log(role, outcome(result), Date.now() - start);
      return result;
    } catch (error) {
      log(role, 'infrastructure failure', Date.now() - start, error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
  const baseline = await timed('verifier', () => capturePassingTests(runner, packageDir, testCommand, survivor),
    () => 'baseline captured');
  const before = await snapshot(git, packageDir);
  const { result: { writer, status, limit }, changed } = await timed('writer', async () => {
    const result = await writeTest(runner, settings, packageDir, attemptDir, prompt);
    const changed = await snapshot(git, packageDir) !== before;
    if (!changed && result.status !== 'completed' && !result.limit) {
      throw new Error(`Tirion did not complete and changed no files (${result.diagnostic}); this attempt can be resumed.`);
    }
    return { result, changed };
  }, ({ changed }) => changed ? 'test written' : 'no edit');
  if (changed) {
    // A valid Tirion result with file changes goes to the Verifier regardless of the reported outcome.
    const verification = await timed('verifier', () => verify(runner, packageDir, testCommand, survivor,
      join(attemptDir, 'mutation.json'), baseline), (result) => result.failedCheck ? `rejected (${result.failedCheck})` : 'accepted');
    const diff = verification.verdict === 'accepted'
      ? await git(['diff', '--no-color', '--no-ext-diff', '--binary', 'HEAD', '--', testFileFor(survivor.file)], packageDir, true) : null;
    return { attempt: { number, writer, verification }, diff };
  }

  const claim = status === 'completed' ? readClaim(writer.answer) : undefined;
  if (claim) return { attempt: { number, writer, verification: null, claim }, diff: null };

  const evidence = limit ? `Tirion reached ${limit} without changing files.`
    : `Tirion completed without changing files or providing a claim.${writer.answer ? ` Reply: ${writer.answer.slice(0, 1000)}` : ''}`;
  return { attempt: { number, writer, verification: { verdict: 'rejected', failedCheck: 'writer', evidence } }, diff: null };
}
