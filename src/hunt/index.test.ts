import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HuntSettings } from '../config.js';
import { shortHash } from '../scout/batches.js';
import type { CaptureRunner, Command } from '../scout/runner.js';
import { survivorKey, type Survivor } from '../scout/survivors.js';
import { loadTarget } from '../scout/target.js';
import { runHunt } from './index.js';
import { attemptDirectory, huntIdentity, publishOutcome, type Outcome } from './results.js';

const sha = 'a'.repeat(40);
const mutation: Survivor = {
  file: 'src/add/index.ts', line: 10, column: 4, endLine: 10, endColumn: 5, mutatorName: 'ArithmeticOperator',
  replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived',
};
const survivor = { ...mutation, key: survivorKey(mutation) };
const diff = 'diff --git a/pkgs/core/src/add/test.ts b/pkgs/core/src/add/test.ts\n+new test\n';

type Captured = Awaited<ReturnType<CaptureRunner['capture']>>;

function response(data: Record<string, unknown>, code = 0): Captured {
  return { stdout: JSON.stringify(data), stderr: 'progress\n', code, signal: null };
}

// Exercise the real SQLite journal and filesystem, but never launch Tirion, Git, Vitest, or Stryker.
describe('Hunt', () => {
  let root: string;
  let settings: HuntSettings;
  let calls: Command[];
  let edited: boolean;
  let failUntil: number;
  let crashAfterAttempt: boolean;
  let runner: CaptureRunner;
  let captureOverride: ((call: number) => Captured) | undefined;
  const templatePath = () => join(root, 'templates', 'writer-prompt.md');
  const promptHash = () => shortHash(readFileSync(templatePath(), 'utf8'));
  const identity = () => huntIdentity(survivor.key, promptHash());
  const hunt = () => runHunt(root, settings, 1, runner);
  const prompts = () => calls.filter(({ command }) => command === 'fake-tirion').map(({ args }) => args[1]);
  const outcomeLines = () => readFileSync(join(settings.stateDir, 'outcomes.jsonl'), 'utf8').trimEnd().split('\n');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gs-hunt-'));
    settings = { stateDir: join(root, 'state'), target: 'date-fns', writer: { profile: 'fake', model: 'fake' },
      effort: 'medium', tirionBin: 'fake-tirion' };
    calls = [];
    edited = false;
    failUntil = 0;
    crashAfterAttempt = false;
    captureOverride = undefined;
    mkdirSync(settings.stateDir);
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ target: 'date-fns', sha, survivors: [survivor] }));
    mkdirSync(join(root, 'targets'));
    mkdirSync(join(root, 'templates'));
    writeFileSync(join(root, 'targets', 'date-fns.json'), JSON.stringify(loadTarget(process.cwd(), 'date-fns')));
    for (const file of ['writer-prompt.md', 'stryker.gs.mjs.template', 'vitest.stryker.config.ts.template']) {
      writeFileSync(join(root, 'templates', file), readFileSync(join('templates', file)));
    }
    runner = {
      run: vi.fn(async (request: Command) => {
        await Promise.resolve();
        calls.push(request);
        const { command, args, env } = request;
        if (command === 'git') {
          if (args[0] === 'clone') mkdirSync(join(args.at(-1) ?? '', 'pkgs', 'core'), { recursive: true });
          if (args[0] === 'ls-remote') return `${sha}\tHEAD\n`;
          if (args[0] === 'rev-parse') return `${sha}\n`;
          if (args[0] === 'config') return 'core.autocrlf\nfalse\0';
          if (args[0] === 'diff' && args.includes('--name-only')) return edited ? 'src/add/test.ts\0' : '';
          if (args[0] === 'diff') return edited ? diff : '';
          if (args[0] === 'clean') {
            if (crashAfterAttempt) throw new Error('interrupted between attempt 1 and retry');
            edited = false;
          }
        }
        if (args.includes('stryker') && env?.GS_STRYKER_REPORT) {
          writeFileSync(env.GS_STRYKER_REPORT, JSON.stringify({ files: { [survivor.file]: { mutants: [{
            location: { start: { line: survivor.line, column: survivor.column } },
            mutatorName: survivor.mutatorName, replacement: survivor.replacement, status: 'Killed',
          }] } } }));
        }
        return '';
      }),
      capture: vi.fn(async (request: Command) => {
        await Promise.resolve();
        calls.push(request);
        const call = prompts().length;
        edited = call > failUntil;
        return captureOverride?.(call) ?? response({ final_text: 'Checks negative inputs.',
          outcome: { status: edited ? 'incomplete' : 'completed' },
          usage: { session: { output_tokens: 12, subscription_covered_usd_micros: 42 } } });
      }),
    };
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('publishes an accepted patch with metadata, resets src, and replays an outcome without more agent calls', async () => {
    const [outcome] = await hunt();
    expect(outcome).toMatchObject({ verdict: 'accepted', key: survivor.key, sha, attempts: [{ number: 1 }] });
    const patch = readFileSync(join(settings.stateDir, 'accepted', `${encodeURIComponent(identity())}.patch`), 'utf8');
    expect(patch).toContain('Checks negative inputs.');
    expect(patch).toContain('was Killed');
    expect(patch).toContain('"output_tokens":12');
    expect(patch).toContain('"subscription_covered_usd_micros":42');
    expect(patch).toMatch(/diff --git/);
    expect(edited).toBe(false);
    expect(calls.find(({ args }) => args[0] === 'clone')?.args.at(-1)).toBe(join(settings.stateDir, 'work', 'date-fns', 'writer-cloning'));
    expect(await hunt()).toEqual([outcome]);
    expect(prompts()).toHaveLength(1);
    expect(outcomeLines()).toHaveLength(1);
    expect(readdirSync(join(root, 'runs')).every((file) => file.endsWith('-hunt.log'))).toBe(true);
  });

  it('adds the previous check and evidence to one retry, then persists stubborn', async () => {
    failUntil = 2;
    expect(await hunt()).toMatchObject([{ verdict: 'stubborn', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()[1]).toContain('failed the writer check');
    expect(prompts()[1]).toContain('without changing files or providing a claim');
    expect(readFileSync(join(attemptDirectory(settings.stateDir, identity(), 2), 'stderr.log'), 'utf8')).toBe('progress\n');
    expect(existsSync(join(settings.stateDir, 'accepted'))).toBe(false);
    await hunt();
    expect(prompts()).toHaveLength(2);
    expect(outcomeLines()).toHaveLength(1);
  });

  it('resumes at the retry after an interruption between the attempts', async () => {
    failUntil = 1;
    crashAfterAttempt = true;
    await expect(hunt()).rejects.toThrow('interrupted between attempt 1 and retry');
    expect(prompts()).toHaveLength(1);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    crashAfterAttempt = false;
    expect(await hunt()).toMatchObject([{ verdict: 'accepted', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('without changing files or providing a claim');
    expect(outcomeLines()).toHaveLength(1);
  });

  it.each([
    { what: 'launch failure', message: 'Could not start Tirion', result: () => { throw new Error('ENOENT'); } },
    { what: 'provider connection loss', message: 'exit 75', result: () => response({ outcome: { status: 'cancelled' } }, 75) },
    { what: 'malformed output', message: 'no parseable result JSON', result: () => ({ ...response({}, 1), stdout: '{truncated' }) },
    { what: 'permission failure with no edits', message: 'fail_on_ask', result: () => response({ outcome: { status: 'failed' },
      incomplete: { reason: 'fail_on_ask', had_tool_successes: true } }, 1) },
  ])('stops on $what and resumes the same attempt', async ({ result, message }) => {
    failUntil = 1;
    captureOverride = result;
    await expect(hunt()).rejects.toThrow(message);
    expect(prompts()).toHaveLength(1);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    captureOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'accepted', attempts: [{ number: 1 }] }]);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toBe(prompts()[0]);
  });

  it('keeps a completed first attempt when the retry hits an infrastructure error', async () => {
    failUntil = 2;
    captureOverride = (call) => call === 1 ? response({ outcome: { status: 'completed' } })
      : response({ outcome: { status: 'cancelled' } }, 75);
    await expect(hunt()).rejects.toThrow('exit 75');
    captureOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'accepted', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toBe(prompts()[1]);
    expect(prompts()[2]).toContain('failed the writer check');
  });

  const cancelled = { outcome: { status: 'cancelled' }, incomplete: { reason: 'cancelled' }, exit_classification: 'cancelled' };

  it('counts a cancellation at 95% of the timeout with exit 143 as a failed attempt', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      failUntil = 2;
      captureOverride = () => {
        vi.advanceTimersByTime(171_000);
        return response(cancelled, 143);
      };
      expect(await hunt()).toMatchObject([{ verdict: 'stubborn', attempts: [{ number: 1 }, { number: 2 }] }]);
      expect(prompts()).toHaveLength(2);
      expect(prompts()[1]).toContain('reached --timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { elapsedMs: 170_999, code: 143 },
    { elapsedMs: 180_000, code: 130 },
  ])('resumes the same attempt after cancellation at $elapsedMs ms with exit $code', async ({ elapsedMs, code }) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      failUntil = 1;
      captureOverride = () => {
        vi.advanceTimersByTime(elapsedMs);
        return response(cancelled, code);
      };
      await expect(hunt()).rejects.toThrow('Tirion did not complete and changed no files (cancelled: cancelled)');
      expect(prompts()).toHaveLength(1);
      expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
      captureOverride = undefined;
      expect(await hunt()).toMatchObject([{ verdict: 'accepted', attempts: [{ number: 1 }] }]);
      expect(prompts()[1]).toBe(prompts()[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts hitting --max-model-requests without an edit as a real failure', async () => {
    failUntil = 2;
    captureOverride = () => response({ outcome: { status: 'incomplete', reason: 'step_limit' } }, 1);
    expect(await hunt()).toMatchObject([{ verdict: 'stubborn', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('reached --max-model-requests');
  });

  it.each([
    ['EQUIVALENT', 'equivalent-claimed'], ['UNREALISTIC', 'unrealistic-claimed'],
  ] as const)('records %s plus the reason without retries or verification', async (marker, verdict) => {
    failUntil = 2;
    const explanation = 'The two branches produce the same documented value.\nHere is why.';
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: `${marker}: ${explanation}` });
    expect(await hunt()).toMatchObject([{ verdict, explanation, attempts: [{ number: 1, verification: null }] }]);
    await hunt();
    expect(prompts()).toHaveLength(1);
    expect(calls.filter(({ args }) => args.includes('vitest'))).toHaveLength(0);
    expect(outcomeLines()).toHaveLength(1);
    expect(outcomeLines()[0]).toContain(JSON.stringify(explanation));
    expect(existsSync(join(settings.stateDir, 'accepted'))).toBe(false);
  });

  it('lets the Verifier decide when an edit accompanies a claim', async () => {
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: Not a real claim.' });
    expect(await hunt()).toMatchObject([{ verdict: 'accepted', attempts: [{ verification: { verdict: 'accepted' } }] }]);
    expect(prompts()).toHaveLength(1);
  });

  it('uses a fresh attempt and outcome identity when the template changes, and replays an unchanged template', async () => {
    const oldHash = promptHash();
    const oldIdentity = identity();
    expect(await hunt()).toMatchObject([{ promptHash: oldHash, verdict: 'accepted' }]);
    writeFileSync(templatePath(), readFileSync(templatePath(), 'utf8') + '\nTry another strategy.\n');
    expect(promptHash()).not.toBe(oldHash);
    expect(await hunt()).toMatchObject([{ promptHash: promptHash(), verdict: 'accepted', attempts: [{ number: 1 }] }]);
    await hunt();
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('Try another strategy.');
    for (const key of [oldIdentity, identity()]) {
      expect(existsSync(join(attemptDirectory(settings.stateDir, key, 1), 'stdout.json'))).toBe(true);
      expect(existsSync(join(settings.stateDir, 'accepted', `${encodeURIComponent(key)}.patch`))).toBe(true);
    }
    expect(outcomeLines()).toHaveLength(2);
    expect(calls.filter(({ args }) => args[0] === 'clone')).toHaveLength(1);
  });

  it('publishes a replayed finalization without appending a duplicate line', () => {
    const outcome: Outcome = { key: survivor.key, sha, target: 'date-fns', promptHash: promptHash(), verdict: 'stubborn', attempts: [] };
    publishOutcome(settings.stateDir, outcome, undefined);
    publishOutcome(settings.stateDir, outcome, undefined);
    expect(outcomeLines()).toEqual([JSON.stringify(outcome)]);
  });
});
