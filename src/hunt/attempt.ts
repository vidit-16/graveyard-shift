import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { verify } from '../verifier/index.js';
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
  testCommand: string, survivor: Survivor, number: number, attemptDir: string, prompt: string): Promise<JournaledAttempt> {
  const before = await snapshot(git, packageDir);
  const { writer, status, limit, diagnostic } = await writeTest(runner, settings, packageDir, attemptDir, prompt);
  if (await snapshot(git, packageDir) !== before) {
    // A valid Tirion result with file changes goes to the Verifier regardless of the reported outcome.
    const verification = await verify(runner, packageDir, testCommand, survivor, join(attemptDir, 'mutation.json'));
    const diff = verification.verdict === 'accepted'
      ? await git(['diff', '--no-color', '--no-ext-diff', '--binary', 'HEAD', '--', testFileFor(survivor.file)], packageDir, true) : null;
    return { attempt: { number, writer, verification }, diff };
  }

  if (status !== 'completed' && !limit) {
    throw new Error(`Tirion did not complete and changed no files (${diagnostic}); this attempt can be resumed.`);
  }
  const claim = status === 'completed' ? readClaim(writer.answer) : undefined;
  if (claim) return { attempt: { number, writer, verification: null, claim }, diff: null };

  const evidence = limit ? `Tirion reached ${limit} without changing files.`
    : `Tirion completed without changing files or providing a claim.${writer.answer ? ` Reply: ${writer.answer.slice(0, 1000)}` : ''}`;
  return { attempt: { number, writer, verification: { verdict: 'rejected', failedCheck: 'writer', evidence } }, diff: null };
}
