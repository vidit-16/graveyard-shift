import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { parseOmegaProofReceipt } from '@future-agi/omega-core';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HuntSettings } from '../config.js';
import { shortHash } from '../scout/batches.js';
import { openProofLedger, verifyLedger } from '../ledger.js';
import type { CaptureRunner, Command } from '../scout/runner.js';
import { survivorKey, survivorLabels, type Survivor } from '../scout/survivors.js';
import { loadTarget } from '../scout/target.js';
import { ModelInterruption } from '../tirion.js';
import { planCalls } from '../night/limits.js';
import { activity, openScoutJournal } from '../journal.js';
import { reviewerPrompt } from '../reviewer/index.js';
import type { JournaledAttempt } from './attempt.js';
import { roundQueue } from '../night/queue.js';
import { runHunt, type Unfinished } from './index.js';
import { attemptDirectory, huntIdentity, publishOutcome, type Outcome } from './results.js';

const sha = 'a'.repeat(40);
const mutation: Survivor = {
  file: 'src/add/index.ts', line: 10, column: 4, endLine: 10, endColumn: 5, mutatorName: 'ArithmeticOperator',
  replacement: '-', originalLine: 'a + b', mutatedLine: 'a - b', status: 'Survived',
};
const survivor = { ...mutation, key: survivorKey(mutation) };
const sibling = { ...survivor, line: 12, endLine: 12, key: '' };
sibling.key = survivorKey(sibling);
const diff = 'diff --git a/pkgs/core/src/add/test.ts b/pkgs/core/src/add/test.ts\n@@ -1,0 +2 @@\n+new test\n';
const bugExplanation = 'The docs disagree.\nPromise: “returns the sum”.\nWhen: adding 1 and 2.\n```ts\nimport { it, expect } from "vitest";\nimport { add } from "./index.js";\nit("adds", () => expect(add(1, 2)).toBe(3));\n```';
const bugDecision = response({ outcome: { status: 'completed' }, final_text: JSON.stringify({ decision: 'bug',
  reason: 'The current code returns the wrong sum', promise: 'returns the sum', when: 'adding 1 and 2' }) });

type Captured = Awaited<ReturnType<CaptureRunner['capture']>>;

function response(data: Record<string, unknown>, code = 0): Captured {
  return { stdout: JSON.stringify(data), stderr: 'tirion: progress\n', code, signal: null };
}

// Exercise the real SQLite journal and filesystem, but never launch Tirion, Git, Vitest, or Stryker.
// Journal replays can exceed Vitest's default timeout under parallel filesystem load on Windows.
describe('Hunt', { timeout: 30_000 }, () => {
  let root: string;
  let settings: HuntSettings;
  let calls: Command[];
  let edited: boolean;
  let failUntil: number;
  let crashAfterAttempt: boolean;
  let missingMutant: boolean;
  let survivedMutant: boolean;
  let headEntries: string;
  let reproduction: 'fails' | 'passes' | 'load-error';
  let reproductionPaths: boolean;
  let runner: CaptureRunner;
  let captureOverride: ((call: number) => Captured) | undefined;
  let reviewOverride: ((call: number, request: Command) => Captured) | undefined;
  const templatePath = () => join(root, 'templates', 'writer-prompt.md');
  const promptHash = () => shortHash(readFileSync(templatePath(), 'utf8'));
  const identity = () => huntIdentity(survivor.key, promptHash());
  const hunt = () => runHunt(root, settings, 1, runner);
  const prompts = () => calls.filter(({ tirionRole }) => tirionRole === 'writer').map(({ args }) => args[1]);
  const reviews = () => calls.filter(({ tirionRole }) => tirionRole === 'reviewer');
  const reviewReply = (decision: string, reason = 'Documented behavior.') =>
    response({ outcome: { status: 'completed' }, final_text: `Reviewed.\n${JSON.stringify({ decision, reason })}` });
  const outcomeLines = () => readFileSync(join(settings.stateDir, 'outcomes.jsonl'), 'utf8').trimEnd().split('\n');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gs-hunt-'));
    settings = { stateDir: join(root, 'state'), target: 'date-fns', writer: { profile: 'fake', model: 'fake' },
      effort: 'medium', bugEffort: 'high', tirionBin: 'fake-tirion', reviewer: { profile: 'other', model: 'other' } };
    calls = [];
    edited = false;
    failUntil = 0;
    crashAfterAttempt = false;
    missingMutant = false;
    survivedMutant = false;
    headEntries = '';
    reproduction = 'fails';
    reproductionPaths = false;
    captureOverride = undefined;
    reviewOverride = undefined;
    mkdirSync(settings.stateDir);
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ target: 'date-fns', sha, survivors: [survivor] }));
    mkdirSync(join(root, 'targets'));
    mkdirSync(join(root, 'templates'));
    writeFileSync(join(root, 'targets', 'date-fns.json'), JSON.stringify({ ...loadTarget(process.cwd(), 'date-fns'), upstreamRepo: undefined }));
    for (const file of ['writer-prompt.md', 'reviewer-prompt.md', 'stryker.gs.mjs.template', 'vitest.stryker.config.ts.template']) {
      writeFileSync(join(root, 'templates', file), readFileSync(join('templates', file), 'utf8').replaceAll('\r\n', '\n'));
    }
    runner = {
      run: vi.fn(async (request: Command) => {
        await Promise.resolve();
        calls.push(request);
        const { command, args, cwd, env } = request;
        if (command === 'git') {
          if (args[0] === 'clone') for (const path of ['.git', join('pkgs', 'core')]) mkdirSync(join(args.at(-1) ?? '', path), { recursive: true });
          if (args[0] === 'ls-remote') return `${sha}\tHEAD\n`;
          if (args[0] === 'rev-parse') return `${sha}\n`;
          if (args[0] === 'ls-tree') return headEntries;
          if (args[0] === 'config') return 'core.autocrlf\nfalse\0';
          if (args[0] === 'diff' && args.includes('--name-only')) return edited ? 'src/add/test.ts\0' : '';
          if (args[0] === 'diff') return edited && !args.some((arg) => arg.startsWith(':(top,literal,exclude)')) ? diff : '';
          if (args[0] === 'apply') edited = true;
          if (args[0] === 'clean') {
            if (crashAfterAttempt) throw new Error('interrupted between attempt 1 and retry');
            edited = false;
          }
        }
        if (args.includes('stryker') && env?.GS_STRYKER_REPORT) {
          writeFileSync(env.GS_STRYKER_REPORT, JSON.stringify({ files: { [survivor.file]: { mutants: missingMutant ? [] : [{
            location: { start: { line: survivor.line, column: survivor.column }, end: { line: survivor.endLine, column: survivor.endColumn } },
            mutatorName: survivor.mutatorName, replacement: survivor.replacement, status: survivedMutant ? 'Survived' : 'Killed',
          }, ...(args.some((arg) => arg.includes(':12-12')) ? [{
            location: { start: { line: sibling.line, column: sibling.column }, end: { line: sibling.endLine, column: sibling.endColumn } },
            mutatorName: sibling.mutatorName, replacement: sibling.replacement, status: 'Killed',
          }] : [])] } } }));
        }
        const report = args.find((arg) => arg.startsWith('--outputFile='));
        if (report) {
          expect(report).not.toContain('%');
          writeFileSync(join(cwd, report.slice('--outputFile='.length)), JSON.stringify({ testResults: [{
            assertionResults: (edited ? ['old', 'new'] : ['old']).map((fullName) => ({ status: 'passed', fullName })),
          }] }));
        }
        return '';
      }),
      capture: vi.fn(async (request: Command) => {
        await Promise.resolve();
        calls.push(request);
        if (request.tirionRole === 'reviewer') return reviewOverride?.(reviews().length, request) ?? reviewReply('approve');
        if (!request.tirionRole) {
          const output = request.args.find((arg) => arg.startsWith('--outputFile='))?.slice('--outputFile='.length) ?? '';
          expect(request.cwd).toContain('gs-repro-');
          expect(request.args).toContain('src/add/test.ts');
          expect(readFileSync(join(request.cwd, 'src', 'add', 'test.ts'), 'utf8')).toContain('expect(add(1, 2)).toBe(3)');
          const stack = reproductionPaths ? `\n    at ${request.cwd.replaceAll('\\', '/')}/src/add/test.ts:2:3` : '';
          const test = { fullName: 'adds', status: reproduction === 'passes' ? 'passed' : 'failed',
            failureMessages: reproduction === 'fails' ? [`AssertionError: expected -1 to be 3${stack}`] : ['TypeError: invalid call'] };
          writeFileSync(join(request.cwd, output), JSON.stringify({ testResults: [{ assertionResults: [test] }] }));
          return { code: reproduction === 'passes' ? 0 : 1, signal: null,
            stdout: reproductionPaths ? ` RUN  v5.0.1 ${request.cwd}` : '', stderr: '' };
        }
        const call = prompts().length;
        edited = call > failUntil;
        return captureOverride?.(call) ?? response({ final_text: 'Checks negative inputs.',
          outcome: { status: 'completed' },
          usage: { session: { output_tokens: 12, subscription_covered_usd_micros: 42 } } });
      }),
    };
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

  it('publishes an approved patch with metadata, resets src, and replays an outcome without more agent calls', async () => {
    const [outcome] = await hunt();
    expect(outcome).toMatchObject({ verdict: 'approved', key: survivor.key, sha, attempts: [{ number: 1 }] });
    const patch = readFileSync(join(settings.stateDir, 'approved', settings.target, sha, `${encodeURIComponent(identity())}.patch`), 'utf8');
    expect(patch).toContain('Checks negative inputs.');
    expect(patch).toContain('was Killed');
    expect(patch).toContain('"output_tokens":12');
    expect(patch).toContain('"subscription_covered_usd_micros":42');
    expect(patch).toMatch(/diff --git/);
    const path = join(settings.stateDir, 'mailbox', settings.target, sha);
    const mailbox = JSON.parse(readFileSync(join(path, readdirSync(path)[0] ?? 'missing'), 'utf8')) as {
      deliveries: { status: string; message: { from: { id: string }; to: { id: string } } }[];
    };
    expect(mailbox.deliveries.map(({ status, message }) => `${message.from.id} -> ${message.to.id}: ${status}`)).toEqual([
      'scout -> verifier: acknowledged', 'verifier -> writer: acknowledged', 'scout -> writer: acknowledged',
      'writer -> verifier: acknowledged', 'verifier -> reviewer: acknowledged', 'reviewer -> reporter: acknowledged',
    ]);
    expect(edited).toBe(false);
    const staging = calls.find(({ args }) => args[0] === 'clone')?.args.at(-1) ?? '';
    expect(staging.startsWith(join(settings.stateDir, 'work', 'date-fns', 'writer-cloning-'))).toBe(true);
    expect(existsSync(dirname(staging))).toBe(false);
    expect(await hunt()).toEqual([outcome]);
    expect(prompts()).toHaveLength(1);
    expect(outcomeLines()).toHaveLength(1);
    expect(readdirSync(join(root, 'runs')).filter((file) => file.endsWith('-hunt.log'))).toHaveLength(2);
  });

  it.each([true, false])('covers an extra kill only after approval (%s)', async (approved) => {
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors: [survivor, sibling] }));
    if (!approved) reviewOverride = () => reviewReply('reject');
    const outcomes = await runHunt(root, settings, 1, runner, (items) => {
      if (approved) expect(items).toEqual([]);
    });
    expect(calls.find(({ args }) => args.includes('--mutate'))?.args.at(-1)).toBe(`${survivor.file}:10-10,${sibling.file}:12-12`);
    if (approved) {
      expect(outcomes).toMatchObject([{ verdict: 'approved' }, { verdict: 'covered', key: sibling.key, coveredBy: survivor.key, attempts: [] }]);
      expect(prompts()).toHaveLength(1);
      expect(reviews()).toHaveLength(1);
      expect(await hunt()).toEqual(outcomes);
      expect(verifyLedger(settings.stateDir).count).toBe(2);
      writeFileSync(templatePath(), `${readFileSync(templatePath(), 'utf8')}\nNew prompt wording.\n`);
      expect(await runHunt(root, settings, 2, runner)).toMatchObject([{ verdict: 'approved' }, { verdict: 'covered', key: sibling.key }]);
      expect(prompts()).toHaveLength(2);
    } else {
      expect(outcomes).toMatchObject([{ verdict: 'rejected-by-reviewer' }]);
      expect(verifyLedger(settings.stateDir).count).toBe(1);
    }
  }, 30_000);

  it.each([true, false])('retries a reviewer permission stop, moves on, then resumes once (time left: %s)', async (timeLeft) => {
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors: [survivor, sibling] }));
    // Claims have no tests that could incidentally cover the second survivor.
    failUntil = Infinity;
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: Both branches return the same value.' });
    const path = '**/@date-fns/tz/package.json';
    const reason = `Permission denied for glob ${path}`;
    reviewOverride = (call) => call === 3 ? reviewReply('approve') : {
      ...response(call === 1 ? { exit_classification: 'permission_fail' } : { incomplete: { reason: 'fail_on_ask' } }, 1),
      stderr: `error: unrelated text\npermission: glob, ${path}, denied under fail-on-ask: reads outside this workspace\n`,
    };
    const pause = vi.fn(() => Promise.resolve());
    const connected = vi.fn(() => Promise.resolve(true));
    settings.plan = planCalls({ writer: { primary: settings.writer }, reviewer: { primary: settings.reviewer } }, undefined, {
      deadline: Infinity, now: Date.now, sleep: () => Promise.reject(new Error('unexpected wait')),
      connected, waitForNetwork: connected, pause, record: () => Promise.resolve(), raw: () => {},
      health: () => Promise.reject(new Error('unexpected health check')),
    }).call;
    settings.plan.hasTime = () => timeLeft;
    const report = vi.fn<(items: Unfinished[]) => void>();
    const onResult = vi.fn(() => Promise.resolve());
    const night = '2026-01-02';
    expect(await runHunt(root, settings, 2, runner, report, { onResult, night })).toMatchObject([{ key: sibling.key, verdict: 'equivalent' }]);
    expect(reviews()).toHaveLength(timeLeft ? 4 : 3);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[0]).toContain('Everything you need is in this folder');
    expect(reviews()[0]?.args[1]).toContain('Everything you need is in this folder');
    expect(reviews()[0]?.args[1]).not.toContain('Reminder:');
    expect(reviews()[1]?.args[1]).toContain(`Reminder: ${reason}. Do not repeat the refused request. Answer from the files you already have`);
    expect(reviews()[2]?.args[1]).not.toContain('Reminder:');
    const text = readFileSync(join(root, 'runs', `night-${night}.log`), 'utf8');
    const terminal = timeLeft ? reason : `${reason}; no time left to try again`;
    expect(text).toContain('retrying once after a permission stop');
    expect(text).toContain(`unfinished: ${terminal}`);
    expect(report).toHaveBeenCalledExactlyOnceWith([{ key: survivor.key, error: terminal }]);
    expect(onResult).toHaveBeenCalledWith(survivor.key, 'permission', terminal, 'reviewer', reason);
    if (timeLeft) {
      expect(text).toContain('put back in the queue once');
      expect(text).toContain('trying again after the permission stop');
      expect(reviews()[3]?.args[1]).toContain(`Reminder: ${reason}`);
      expect(onResult).toHaveBeenCalledWith(survivor.key, 'permission-requeued', reason, 'reviewer', reason);
    } else expect(text).not.toContain('put back in the queue');
    expect(pause).not.toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
  });

  it.each([[false, false], [true, false], [true, true]])('records the review across cutoff (claim: %s, grace: %s)', async (claim, grace) => {
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors: [survivor, sibling] }));
    if (claim) {
      failUntil = Infinity;
      captureOverride = () => response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: Same value.' });
    }
    let now = Date.now();
    const deadline = now + 60_000;
    const claimGrace = vi.fn(() => Promise.resolve(true));
    const { call } = planCalls({ writer: { primary: settings.writer }, reviewer: { primary: settings.reviewer } }, undefined, {
      deadline, now: () => now, sleep: () => Promise.reject(new Error('unexpected wait')),
      connected: () => Promise.resolve(true), waitForNetwork: () => Promise.resolve(true), pause: () => Promise.resolve(),
      record: () => Promise.resolve(), raw: () => {}, claimGrace, health: () => Promise.reject(new Error('unexpected health check')),
    });
    settings.plan = (role, primary, run, ...args) => {
      if (role === 'reviewer') now = deadline - (grace ? 0 : 1000);
      return call(role, primary, async (model) => {
        const result = await run(model);
        if (role === 'reviewer') now = deadline + 7000;
        return result;
      }, ...args);
    };
    settings.plan.checkWriter = () => call.checkWriter?.() ?? Promise.resolve();
    const outcomes = await runHunt(root, settings, 2, runner, undefined, { admit: (key) => Promise.resolve(key === survivor.key || now < deadline) });
    expect(outcomes).toMatchObject(claim ? [{ key: survivor.key, verdict: 'equivalent' }]
      : [{ key: survivor.key, verdict: 'approved' }, { key: sibling.key, verdict: 'covered', explanation: 'Covered by the test for add 10:4.' }]);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(1);
    expect(claimGrace).toHaveBeenCalledTimes(grace ? 1 : 0);
  });

  it('does not review or publish a test whose Writer finishes after the deadline', async () => {
    let now = Date.now();
    const deadline = now + 60_000;
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      captureOverride = () => {
        now = deadline + 1;
        return response({ outcome: { status: 'completed' }, final_text: 'Wrote a test.' });
      };
      const claimGrace = vi.fn(() => Promise.resolve(true));
      settings.plan = planCalls({ writer: { primary: settings.writer }, reviewer: { primary: settings.reviewer } }, undefined, {
        deadline, now: Date.now, sleep: () => Promise.reject(new Error('unexpected wait')),
        connected: () => Promise.resolve(true), waitForNetwork: () => Promise.resolve(true), pause: () => Promise.resolve(),
        record: () => Promise.resolve(), raw: () => {}, claimGrace, health: () => Promise.reject(new Error('unexpected health check')),
      }).call;
      expect(await hunt()).toEqual([]);
      expect(prompts()).toHaveLength(1);
      expect(reviews()).toEqual([]);
      expect(claimGrace).not.toHaveBeenCalled();
      expect(existsSync(join(settings.stateDir, 'approved'))).toBe(false);
      expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
      expect(existsSync(join(settings.stateDir, 'proof-ledger.sqlite'))).toBe(false);
    } finally { wallClock.mockRestore(); }
  });

  it.each(['timeout', 'permission'])('retries a verified survivor in the next round after %s without writing or verifying again', async (failure) => {
    const date = '2026-07-11';
    const shift = { date, start: 0, deadline: Infinity, max: null, roundSize: 1 };
    const journal = await openScoutJournal(settings.stateDir, 'night-phase:date-fns', date);
    try {
      const controller = { history: [], pause: () => Promise.resolve() };
      const first = await roundQueue(journal, { phase: 'hunt', id: 'hunt:1', shift, limit: 1 }, Date.now, controller);
      writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors: [survivor, sibling] }));
      reviewOverride = () => failure === 'timeout' ? response({ outcome: { status: 'cancelled' } }, 143)
        : { ...response({ exit_classification: 'permission_fail' }, 1), stderr: 'permission: shell, denied\n' };
      const onResult = vi.fn(first.onResult);
      expect(await runHunt(root, settings, 1, runner, undefined, { ...first, onResult })).toEqual([]);
      const reason = failure === 'timeout' ? 'timed out' : 'Permission denied for shell';
      const firstRoundCalls = failure === 'timeout' ? 1 : 2;
      const selected = failure === 'timeout' ? [settings.reviewer] : [];
      expect(onResult).toHaveBeenCalledExactlyOnceWith(survivor.key, failure === 'permission' ? 'permission-requeued' : failure,
        reason, 'reviewer', expect.any(String), ...selected);
      expect(reviews()).toHaveLength(firstRoundCalls);
      const testRuns = () => calls.filter(({ args }) => args.some((arg) => arg.startsWith('--outputFile='))).length;
      const beforeRetry = testRuns();
      const next = await roundQueue(journal, { phase: 'hunt', id: 'hunt:2', shift, limit: 1 }, Date.now, controller);
      reviewOverride = undefined;
      const prioritized = vi.fn(next.priority);
      expect(await runHunt(root, settings, 1, runner, undefined, { ...next, priority: prioritized })).toMatchObject([
        { key: survivor.key, verdict: 'approved' }, { key: sibling.key, verdict: 'covered' },
      ]);
      expect(prioritized).toHaveBeenCalledWith(survivor.key, true);
      expect(prompts()).toHaveLength(1);
      expect(reviews()).toHaveLength(firstRoundCalls + 1);
      expect(calls.filter(({ args }) => args.includes('stryker'))).toHaveLength(1);
      expect(testRuns()).toBe(beforeRetry);
    } finally { journal.close(); }
  });

  it('disambiguates mutations at the same position with a code suffix', () => {
    const nearby = { ...mutation, column: 6, endColumn: 7 };
    const overlapping = { ...mutation, replacement: '*' };
    const label = survivorLabels([mutation, nearby, overlapping]);
    expect(label(survivorKey(nearby))).toBe('add 10:6');
    expect(survivorLabels([nearby], true)(survivorKey(nearby))).toBe('add 10:6 → -');
    expect(label(survivorKey(mutation))).toBe('add 10:4 → -');
    expect(label(survivorKey(overlapping))).toBe('add 10:4 → *');
  });

  it('numbers equal shortened labels in a stable order', () => {
    const first = { ...mutation, replacement: 'aVeryLongExpressionThatEndsOne' };
    const second = { ...first, endColumn: first.endColumn + 1, replacement: 'aVeryLongExpressionThatEndsTwo' };
    const forward = survivorLabels([first, second]);
    const reverse = survivorLabels([second, first]);
    const keys = [first, second].map(survivorKey).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    expect(keys.map(forward)).toEqual(['add 10:4 → aVeryLongExpress…', 'add 10:4 → aVeryLongExpress… #2']);
    expect(keys.map(reverse)).toEqual(keys.map(forward));
  });

  it('logs only the shift milestones in order and keeps full details in JSON', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15, 2, 14, 7).getTime());
    const reason = `First line.\n${'Extra context. '.repeat(15)}`;
    reviewOverride = () => reviewReply('approve', reason);
    try {
      await hunt();
      await hunt();
    } finally {
      vi.restoreAllMocks();
    }
    const runs = join(root, 'runs');
    const files = readdirSync(runs);
    const lines = readFileSync(join(runs, files.find((file) => file.startsWith('night-')) ?? ''), 'utf8').trimEnd().split('\n').slice(1);
    expect(lines).toEqual([
      '02:14:07  scout → verifier  add 10:4 → -',
      '02:14:07  verifier  add 10:4 → - -> baseline captured',
      '02:14:07  verifier → writer  add 10:4 → -',
      '02:14:07  writer    add 10:4 → - -> started',
      '02:14:07  writer    add 10:4 → - -> test written',
      '02:14:07  writer → verifier  add 10:4 → -',
      '02:14:07  verifier  add 10:4 → - -> accepted',
      '02:14:07  verifier → reviewer  add 10:4 → -',
      '02:14:07  reviewer  add 10:4 → - -> started',
      '02:14:07  reviewer  add 10:4 → - -> approve',
      expect.stringMatching(/^02:14:07 {2}system {4}add 10:4 → - -> approved: First line\. Extra context.{1,105}…$/),
      expect.stringContaining('proof ledger: 1 entries;'),
      expect.stringMatching(/system +picked up again, \d+ finished steps kept$/),
    ]);
    const json = files.filter((file) => file.endsWith('-hunt.log')).map((file) => readFileSync(join(runs, file), 'utf8')).join('');
    for (const event of ['writer -> verifier: sent', 'writer -> verifier: claimed', 'writer -> verifier: acknowledged', 'replayed']) {
      expect(json).toContain(JSON.stringify(event));
    }
    expect(outcomeLines()[0]).toContain(JSON.stringify(reason));
  });

  it('logs one Verifier handoff per Writer step while preserving the retry results and timestamps', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15, 5, 35, 24).getTime());
    failUntil = 1;
    captureOverride = (call) => {
      now.mockReturnValue(new Date(2026, 0, 15, 5, 35, 26 + call * 2).getTime());
      return response({ outcome: { status: 'completed' }, final_text: 'Checks negative inputs.' });
    };
    try {
      expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    } finally { now.mockRestore(); }
    const runs = join(root, 'runs');
    const files = readdirSync(runs);
    const lines = readFileSync(join(runs, files.find((file) => file.startsWith('night-')) ?? ''), 'utf8').trimEnd().split('\n');
    expect(lines.slice(1)).toEqual([
      '05:35:24  scout → verifier  add 10:4 → -',
      '05:35:24  verifier  add 10:4 → - -> baseline captured',
      '05:35:24  verifier → writer  add 10:4 → -',
      '05:35:24  writer    add 10:4 → - -> started',
      '05:35:28  writer    add 10:4 → - -> no edit (4s)',
      '05:35:28  writer → verifier  add 10:4 → -',
      '05:35:28  verifier  add 10:4 → - -> rejected (writer): Tirion completed without changing files or providing a claim. Reply: Checks negative inputs.',
      '05:35:28  scout → verifier  add 10:4 → -',
      '05:35:28  verifier  add 10:4 → - -> baseline captured',
      '05:35:28  verifier → writer  add 10:4 → -',
      '05:35:28  writer    add 10:4 → - -> started',
      '05:35:30  writer    add 10:4 → - -> test written (2s)',
      '05:35:30  writer → verifier  add 10:4 → -',
      '05:35:30  verifier  add 10:4 → - -> accepted',
      '05:35:30  verifier → reviewer  add 10:4 → -',
      '05:35:30  reviewer  add 10:4 → - -> started',
      '05:35:30  reviewer  add 10:4 → - -> approve',
      '05:35:30  system    add 10:4 → - -> approved: Documented behavior.',
      expect.stringContaining('05:35:30  system    proof ledger: 1 entries;'),
    ]);
    const detail = readFileSync(join(runs, files.find((file) => file.endsWith('-hunt.log')) ?? ''), 'utf8');
    expect(detail.match(/verifier -> writer: acknowledged"/g)).toHaveLength(3);
    expect(detail.match(/scout -> writer: acknowledged"/g)).toHaveLength(1);
  });

  it('includes readable one-line reasons for failed calls and infrastructure failures', async () => {
    reviewOverride = (call) => call === 1 ? response({ outcome: { status: 'completed' }, final_text: 'not a decision' })
      : response({ outcome: { status: 'failed' }, error: 'quota exhausted\r\nTry tomorrow.' }, 1);
    expect(await hunt()).toEqual([]);
    const runs = join(root, 'runs');
    const file = readdirSync(runs).find((name) => name.startsWith('night-')) ?? '';
    const log = readFileSync(join(runs, file), 'utf8');
    expect(log).toMatch(/reviewer +add 10:4 → - -> failed call: Reviewer did not end with valid decision JSON\./);
    const failure = log.split('\n').find((line) => line.includes('reviewer  add 10:4 → - -> infrastructure failure; left unfinished:'));
    expect(failure).toContain('quota exhausted Try tomorrow.');
    reviewOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(reviews()).toHaveLength(3);
    expect(prompts()).toHaveLength(1);
    expect(readFileSync(join(runs, file), 'utf8').match(/verifier → reviewer/g)).toHaveLength(2);
  });

  it.each(['writer', 'reviewer'] as const)('logs a survivor left unfinished at the deadline once (%s)', async (role) => {
    settings.plan = async (current, model, run) => {
      if (current === role) throw new ModelInterruption('deadline', 'night deadline reached');
      return run(model);
    };
    const report = vi.fn<(items: Unfinished[]) => void>();
    const onResult = vi.fn(() => Promise.resolve());
    expect(await runHunt(root, settings, 1, runner, report, { onResult })).toEqual([]);
    const runs = join(root, 'runs');
    const file = readdirSync(runs).find((name) => name.startsWith('night-')) ?? '';
    const notes = readFileSync(join(runs, file), 'utf8').split('\n').filter((line) => line.includes('night deadline reached'));
    expect(notes).toEqual([expect.stringContaining(`${role.padEnd(8)}  add 10:4 → - -> left unfinished: night deadline reached`)]);
    expect(report).toHaveBeenCalledExactlyOnceWith([{ key: survivor.key, error: 'night deadline reached' }]);
    expect(onResult).toHaveBeenCalledExactlyOnceWith(survivor.key, 'deadline', 'night deadline reached', undefined, 'night deadline reached');
  });

  it('logs the Verifier result with its failure reason', async () => {
    failUntil = 2;
    expect(await hunt()).toMatchObject([{ verdict: 'stubborn' }]);
    const runs = join(root, 'runs');
    const file = readdirSync(runs).find((name) => name.startsWith('night-')) ?? '';
    const log = readFileSync(join(runs, file), 'utf8');
    expect(log.match(/verifier +add 10:4 → - -> rejected \(writer\): Tirion completed without changing files or providing a claim\./g)).toHaveLength(2);
    expect(log).toMatch(/system +add 10:4 → - -> stubborn\n.*proof ledger:/);
  });

  it('does not append again if interrupted after the ledger write but before publishing the outcome', async () => {
    const output = join(settings.stateDir, 'outcomes.jsonl');
    mkdirSync(output);
    expect(await hunt()).toEqual([]);
    const anchor = verifyLedger(settings.stateDir);
    expect(anchor.count).toBe(1);
    rmSync(output, { recursive: true });
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(verifyLedger(settings.stateDir)).toEqual(anchor);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(1);
    const logs = readdirSync(join(root, 'runs')).filter((file) => file.endsWith('-hunt.log'));
    expect(logs).toHaveLength(2);
    for (const name of logs) expect(readFileSync(join(root, 'runs', name), 'utf8')).toContain(`latest hash: ${anchor.latestHash ?? ''}`);
  });

  it('refuses to start with the same reviewer model, even under a different profile', async () => {
    settings.reviewer.model = settings.writer.model;
    await expect(hunt()).rejects.toThrow('GS_REVIEWER_MODEL must differ');
    expect(calls).toHaveLength(0);
  });

  it('replays only unfinished verification after an interruption inside Stryker', async () => {
    const run = runner.run.bind(runner);
    let verifyCalls = 0;
    runner.run = (request) => {
      if (request.args.includes('stryker') && ++verifyCalls === 1) return Promise.reject(new Error('interrupted inside verification'));
      return run(request);
    };
    expect(await hunt()).toEqual([]);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(0);
    expect(existsSync(join(settings.stateDir, 'proof-ledger.sqlite'))).toBe(false);
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(1);
    expect(verifyCalls).toBe(2);
    expect(verifyLedger(settings.stateDir).count).toBe(1);
    expect(outcomeLines()).toHaveLength(1);
  });

  it('resumes at review after verification finishes, without writing or verifying again', async () => {
    crashAfterAttempt = true;
    expect(await hunt()).toEqual([]);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(0);
    const verifications = calls.filter(({ args }) => args.includes('stryker')).length;
    crashAfterAttempt = false;
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(reviews()).toHaveLength(1);
    expect(prompts()).toHaveLength(1);
    expect(calls.filter(({ args }) => args.includes('stryker'))).toHaveLength(verifications);
  });

  it.each([
    { name: 'launch failure', message: 'Could not start Tirion', result: () => { throw new Error('ENOENT'); } },
    { name: 'provider connection loss', message: 'exit 75', result: () => response({ outcome: { status: 'cancelled' } }, 75) },
    { name: 'malformed output', message: 'no parseable result JSON', result: () => ({ ...response({}, 1), stdout: '{truncated' }) },
    { name: 'quota exhaustion', message: 'out of quota', result: () => response({ outcome: { status: 'failed' }, error: 'out of quota' }, 1) },
  ])('leaves a review unfinished on $name, then resumes without the Writer', async ({ message, result }) => {
    reviewOverride = result;
    const report = vi.fn<(items: Unfinished[]) => void>();
    expect(await runHunt(root, settings, 1, runner, report)).toEqual([]);
    const [unfinished] = report.mock.lastCall?.[0] ?? [];
    expect(unfinished?.key).toBe(survivor.key);
    expect(unfinished?.error).toContain(message);
    expect(reviews()).toHaveLength(1);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    reviewOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(2);
    expect(calls.filter(({ args }) => args.includes('stryker'))).toHaveLength(1);
    expect(outcomeLines()).toHaveLength(1);
    expect(verifyLedger(settings.stateDir).count).toBe(1);
  });

  it('reads an earlier night on standalone Hunt and keeps the same copy on restart', async () => {
    const source = join(root, 'previous');
    mkdirSync(source);
    openProofLedger(source).close?.();
    const priorSha = 'b'.repeat(40);
    settings.earlierStates = [source];
    writeFileSync(join(source, 'survivors.json'), JSON.stringify({ target: settings.target, sha: priorSha, survivors: [survivor] }));
    const previousOutcome = (reason: string) => JSON.stringify({ key: survivor.key, target: settings.target, sha: priorSha,
      attempts: [{ verification: { verdict: 'accepted' }, review: { decision: 'reject', reason } }] });
    const original = join(source, 'outcomes.jsonl');
    writeFileSync(original, previousOutcome('Prior rejection.'));
    reviewOverride = () => response({}, 75);
    expect(await hunt()).toEqual([]);
    expect(reviews()[0]?.args[1]).toContain('Prior rejection.');
    expect(reviews()[0]?.args[1]).toContain('"source":"earlier night"');
    writeFileSync(original, previousOutcome('Do not re-copy.'));
    reviewOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(reviews()[1]?.args[1]).toBe(reviews()[0]?.args[1]);
    expect(readFileSync(join(settings.stateDir, 'earlier', '1', 'outcomes.jsonl'), 'utf8')).toBe(previousOutcome('Prior rejection.'));
    expect(outcomeLines()).toHaveLength(1);
    expect(verifyLedger(settings.stateDir).count).toBe(1);
  });

  it.each([false, true])('freezes earlier rulings across a restart (legacy call: %s)', async (legacy) => {
    const prior = { ...survivor, file: 'src/previous/index.ts' };
    prior.key = survivorKey(prior);
    const hunt = () => runHunt(root, settings, 1, runner, undefined, { excluded: new Set([prior.key]) });
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors: [survivor, prior] }));
    const path = join(settings.stateDir, 'outcomes.jsonl');
    const addPrior = (reason: string) => {
      const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
      writeFileSync(path, previous + JSON.stringify({ key: prior.key, target: settings.target, sha,
        attempts: [{ verification: null, review: { decision: 'reject', reason } }] }) + '\n');
    };
    if (legacy) {
      crashAfterAttempt = true;
      expect(await hunt()).toEqual([]);
      crashAfterAttempt = false;
      const journal = await openScoutJournal(settings.stateDir, `hunt:${settings.target}`, sha);
      try {
        const ids = await journal.completedSteps();
        const id = ids.find((item) => item.startsWith('attempt:1:')) ?? '';
        const recorded = await journal.completedResult(id) as JournaledAttempt;
        const prompt = reviewerPrompt(readFileSync(join(root, 'templates', 'reviewer-prompt.md'), 'utf8'), settings.target, survivor,
          recorded.diff ?? '', recorded.attempt.verification?.evidence ?? '');
        const stepId = `review:1:${shortHash(prompt)}:${shortHash(settings.reviewer.model)}:1:${identity()}`;
        await journal.run([activity(stepId, () => { throw new Error('Old Reviewer interrupted'); })]);
        expect(await journal.hasStep(stepId)).toBe(true);
      } finally { journal.close(); }
    }
    addPrior('Earlier clock ruling.');
    reviewOverride = () => response({}, 75);
    expect(await hunt()).toEqual([]);
    const prompt = reviews()[0]?.args[1];
    expect(prompt?.includes('Earlier clock ruling.')).toBe(!legacy);
    addPrior('New ruling written during the pause.');
    reviewOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(reviews()[1]?.args[1]).toBe(prompt);
    expect(prompts()).toHaveLength(1);
  });

  it('stops after three consecutive Reviewer outages and resumes at review', async () => {
    const survivors = Array.from({ length: 3 }, (_, index) => {
      const item = { ...survivor, endColumn: 5 + index };
      return { ...item, key: survivorKey(item) };
    });
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors }));
    failUntil = survivors.length;
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: unchanged.' });
    reviewOverride = () => response({}, 75);
    const run = () => runHunt(root, settings, 3, runner);
    await expect(run()).rejects.toMatchObject({ exitCode: 75, outcomes: [] });
    expect(reviews()).toHaveLength(3);
    expect(prompts()).toHaveLength(3);
    reviewOverride = undefined;
    expect(await run()).toMatchObject(survivors.map(({ key }) => ({ key, verdict: 'equivalent' })));
    expect(reviews()).toHaveLength(6);
    expect(prompts()).toHaveLength(3);
  }, 30_000);

  it('retries the Reviewer request cap, then records unreviewed', async () => {
    reviewOverride = () => response({ outcome: { status: 'incomplete', reason: 'step_limit' } }, 1);
    const [outcome] = await hunt();
    expect(outcome?.verdict).toBe('unreviewed');
    expect(outcome?.review?.reason).toContain('--max-model-requests');
    expect(reviews()).toHaveLength(2);
    expect(prompts()).toHaveLength(1);
  });

  it('defers the timed-out Reviewer and repeats only that call', async () => {
    reviewOverride = () => response({ outcome: { status: 'cancelled' } }, 143);
    const report = vi.fn<(items: Unfinished[]) => void>();
    expect(await runHunt(root, settings, 1, runner, report)).toEqual([]);
    expect(report).toHaveBeenCalledWith([{ key: survivor.key, error: 'timed out' }]);
    expect(reviews()).toHaveLength(1);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    reviewOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(reviews()).toHaveLength(2);
    expect(prompts()).toHaveLength(1);
    expect(calls.filter(({ args }) => args.includes('stryker'))).toHaveLength(1);
  });

  it('makes scoped reference copies for both models and removes them before checking or saving a patch', async () => {
    const worktree = join(settings.stateDir, 'work', settings.target, 'writer');
    const live = join(worktree, 'pkgs', 'core', '.graveyard-reference');
    mkdirSync(live, { recursive: true });
    mkdirSync(join(worktree, '.git'));
    writeFileSync(join(live, 'README.md'), '# Read-only reference packages\n\nGraveyard Shift generated these copies from Git-tracked files for this call. Do not edit or ship them.\n');
    writeFileSync(join(live, 'orphan'), 'from an interrupted call');
    for (const [file, text] of [
      ['pkgs/tz/package.json', '{"name":"@date-fns/tz"}'], ['pkgs/tz/index.ts', 'tracked timezone code'],
      ['pkgs/tz/.env.local', 'private'], ['pkgs/tz/node_modules/hidden', 'private'], ['pkgs/tz/.git/config', 'private'],
      ['pkgs/tz/link', 'a Git symlink on Windows'], ['pkgs/tz/untracked.ts', 'not tracked'],
      ['pkgs/utc/package.json', '{"name":"@date-fns/utc"}'],
    ] as const) {
      const path = join(worktree, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      if (!file.endsWith('untracked.ts')) headEntries += `${file.endsWith('/link') ? '120000' : '100644'} blob ${sha}\t${file}\0`;
    }
    const checkCopy = (cwd: string) => {
      const directory = join(cwd, '.graveyard-reference');
      expect(new Set(readdirSync(directory))).toEqual(new Set(['@date-fns', 'README.md']));
      expect(readFileSync(join(directory, 'README.md'), 'utf8')).toContain('Read-only');
      const tz = join(directory, '@date-fns', 'tz');
      expect(new Set(readdirSync(tz))).toEqual(new Set(['index.ts', 'package.json']));
      expect(readFileSync(join(tz, 'index.ts'), 'utf8')).toBe('tracked timezone code');
      expect(statSync(join(tz, 'index.ts')).mode & 0o222).toBe(0);
      expect(existsSync(join(directory, '@date-fns', 'utc', 'package.json'))).toBe(true);
    };
    const realRun = runner.run.bind(runner);
    runner.run = (request) => {
      expect(existsSync(live)).toBe(false); // Includes the Writer snapshot and every verifier diff command.
      return realRun(request);
    };
    captureOverride = () => {
      checkCopy(dirname(live));
      return response({ outcome: { status: 'completed' }, final_text: 'Checks negative inputs.' });
    };
    let reviewDirectory = '';
    reviewOverride = (_call, { cwd }) => {
      checkCopy(cwd);
      reviewDirectory = cwd;
      return reviewReply('approve');
    };
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(existsSync(live)).toBe(false);
    expect(existsSync(join(reviewDirectory, '.graveyard-reference'))).toBe(false);
    const artifact = readFileSync(join(settings.stateDir, 'approved', settings.target, sha, `${encodeURIComponent(identity())}.patch`), 'utf8');
    expect(artifact).not.toContain('.graveyard-reference');
    expect(artifact).not.toContain('tracked timezone code');
  });

  it('logs each distinct refusal once per call and keeps the review verdict', async () => {
    const night = '2026-01-03';
    const line = 'tool: glob, **/@date-fns/tz/package.json, denied: never print this secret';
    reviewOverride = () => ({ ...reviewReply('approve'), stderr: `${line}\n${line}\n` });
    expect(await runHunt(root, settings, 1, runner, undefined, { night })).toMatchObject([{ verdict: 'approved' }]);
    const log = readFileSync(join(root, 'runs', `night-${night}.log`), 'utf8');
    expect(log.split('\n').filter((entry) => entry.includes('refused a search'))).toEqual([
      expect.stringContaining('reviewer  add 10:4 → - -> refused a search outside its folder (glob **/@date-fns/tz/package.json); the call went on'),
    ]);
    expect(log).not.toContain('never print this secret');
  });

  it('copies only safe regular files tracked at HEAD into the Reviewer checkout', async () => {
    const packagePath = 'pkgs/core';
    const tracked = ['README.md', `${packagePath}/file with spaces.ts`, `${packagePath}/deleted`,
      `${packagePath}/.env-cache/config`, '.tirion/config.json', '.git/config', `${packagePath}/linked/secret`, `${packagePath}/replaced`];
    const entries = (mode: string, type: string, paths: string[]) => paths.map((file) => `${mode} ${type} ${sha}\t${file}\0`).join('');
    headEntries = entries('100644', 'blob', tracked) + entries('120000', 'blob', [`${packagePath}/head-link`]) +
      entries('160000', 'commit', [`${packagePath}/submodule`]);
    captureOverride = () => {
      const worktree = join(settings.stateDir, 'work', settings.target, 'writer');
      for (const file of ['README.md', `${packagePath}/file with spaces.ts`, `${packagePath}/.env-cache/config`,
        '.tirion/config.json', '.git/config', `${packagePath}/head-link`, `${packagePath}/submodule/file`,
        `${packagePath}/replaced/file`, `${packagePath}/.pnpm-store/cache`, `${packagePath}/staged-only.ts`]) {
        const path = join(worktree, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `worktree content: ${file}`);
      }
      // Windows sandboxes can forbid junction creation; the tracked symlink mode is still tested above.
      if (process.platform !== 'win32') {
        const outside = join(root, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'secret'), 'do not copy');
        symlinkSync(outside, join(worktree, packagePath, 'linked'), 'dir');
      }
      return response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: Same result.' });
    };
    failUntil = 1;
    reviewOverride = (_call, { cwd }) => {
      expect(readdirSync(cwd)).toEqual(['file with spaces.ts']);
      expect(readFileSync(join(cwd, 'file with spaces.ts'), 'utf8')).toBe(`worktree content: ${packagePath}/file with spaces.ts`);
      expect(new Set(readdirSync(join(cwd, '..', '..')))).toEqual(new Set(['README.md', 'pkgs']));
      return reviewReply('approve');
    };
    const unfinished = vi.fn<(items: Unfinished[]) => void>();
    const outcomes = await runHunt(root, settings, 1, runner, unfinished);
    expect(unfinished).not.toHaveBeenCalled();
    expect(outcomes).toMatchObject([{ verdict: 'equivalent' }]);
    expect(calls).toContainEqual(expect.objectContaining({ command: 'git', args: ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], fullStdout: true }));
  });

  it('discards a review checkout that the Reviewer modifies, even if the reply approves', async () => {
    const checkouts: string[] = [];
    reviewOverride = (_call, { cwd }) => {
      checkouts.push(cwd);
      expect(existsSync(join(cwd, 'reviewer-edit'))).toBe(false);
      writeFileSync(join(cwd, 'reviewer-edit'), 'surprise');
      return reviewReply('approve');
    };
    const [result] = await hunt();
    expect(result).toMatchObject({ verdict: 'unreviewed', review: { decision: 'unreviewed' } });
    expect(result?.review?.reason).toContain('Reviewer changed files');
    expect(checkouts).toHaveLength(2);
    expect(checkouts.every((path) => !existsSync(path))).toBe(true);
    expect(existsSync(join(settings.stateDir, 'approved'))).toBe(false);
  });

  it.each([true, false])('retries malformed last-line JSON; second call valid: %s', async (valid) => {
    reviewOverride = (call) => call === 2 && valid ? reviewReply('approve') : response({ outcome: { status: 'completed' },
      final_text: '{"decision":"approve","reason":"Not the last line"}\nnot JSON' });
    expect(await hunt()).toMatchObject([{ verdict: valid ? 'approved' : 'unreviewed' }]);
    expect(reviews()).toHaveLength(2);
    await hunt();
    expect(reviews()).toHaveLength(2);
  });

  it.each([
    ['test', 'approve', 'approved'], ['test', 'reject', 'rejected-by-reviewer'], ['test', 'no-edit', 'rejected-by-reviewer'],
    ['test', 'fails-verification', 'rejected-by-reviewer'],
    ['test', 'invalid', 'unreviewed'], ['claim', 'approve', 'approved'], ['claim', 'reject', 'disputed'],
    ['test', 'claim', 'equivalent'], ['claim', 'claim', 'equivalent'], ['claim', 'no-edit', 'disputed'],
    ['claim', 'invalid', 'unreviewed'],
  ])('gives a rejected %s one revision (%s → %s)', async (initial, revision, verdict) => {
    captureOverride = (call) => {
      const next = call === 1 ? initial : revision;
      edited = next !== 'claim' && next !== 'no-edit';
      survivedMutant = next === 'fails-verification';
      return response({ outcome: { status: 'completed' }, final_text: next === 'claim' ? 'EQUIVALENT: Same documented value.' : 'Test added.' });
    };
    reviewOverride = (call) => reviewReply(call === 1 ? 'reject' : revision === 'invalid' ? 'maybe' : revision === 'reject' ? 'reject' : 'approve', 'Try documented negative inputs.');
    expect(await hunt()).toMatchObject([{ verdict, attempts: [{ number: 1 }, { number: 3 }] }]);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('Try documented negative inputs.');
    expect(reviews()).toHaveLength(revision === 'no-edit' || revision === 'fails-verification' ? 1 : revision === 'invalid' ? 3 : 2);
    expect(existsSync(join(settings.stateDir, 'approved'))).toBe(verdict === 'approved');
  });

  it.each([
    ['EQUIVALENT', 'equivalent', 'Same result.'], ['UNREALISTIC', 'unrealistic', 'Requires undocumented inputs.'],
  ])('records an approved %s revision as %s in the outcome and ledger', async (marker, verdict, explanation) => {
    captureOverride = (call) => {
      edited = call === 1;
      return response({ outcome: { status: 'completed' }, final_text: call === 1 ? 'Test added.' : `${marker}: ${explanation}` });
    };
    reviewOverride = (call) => reviewReply(call === 1 ? 'reject' : 'approve');
    expect(await hunt()).toMatchObject([{ verdict, explanation, review: { decision: 'approve' }, attempts: [
      { number: 1, review: { decision: 'reject' } }, { number: 3, verification: null, review: { decision: 'approve' } },
    ] }]);
    expect(existsSync(join(settings.stateDir, 'approved'))).toBe(false);
    const ledger = openProofLedger(settings.stateDir);
    try {
      const [entry] = ledger.list();
      expect(entry?.decision).toMatchObject({ decision: 'reject', groundTruthReceipts: [] });
      expect(parseOmegaProofReceipt(entry?.decision.metadata?.evidenceProofReceipt).metadata).toMatchObject({ verdict, patchSha256: null });
    } finally { ledger.close?.(); }
  });

  it('adds the previous check and evidence to one retry, then persists stubborn', async () => {
    failUntil = 2;
    expect(await hunt()).toMatchObject([{ verdict: 'stubborn', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()[1]).toContain('failed the writer check');
    expect(prompts()[1]).toContain('without changing files or providing a claim');
    expect(readFileSync(join(attemptDirectory(settings.stateDir, identity(), 2), 'stderr.log'), 'utf8')).toBe('tirion: progress\n');
    expect(existsSync(join(settings.stateDir, 'approved'))).toBe(false);
    await hunt();
    expect(prompts()).toHaveLength(2);
    expect(outcomeLines()).toHaveLength(1);
  });

  it('resumes at the retry after an interruption between the attempts', async () => {
    failUntil = 1;
    crashAfterAttempt = true;
    expect(await hunt()).toEqual([]);
    expect(prompts()).toHaveLength(1);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    crashAfterAttempt = false;
    expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('without changing files or providing a claim');
    expect(outcomeLines()).toHaveLength(1);
  });

  it.each([
    { what: 'launch failure', message: 'Could not start Tirion', result: () => { throw new Error('ENOENT'); } },
    { what: 'provider connection loss', message: 'exit 75', result: () => response({ outcome: { status: 'cancelled' } }, 75) },
    { what: 'malformed output', message: 'no parseable result JSON', result: () => ({ ...response({}, 1), stdout: '{truncated' }) },
    { what: 'permission failure with no edits', message: 'Permission denied for shell', callsBeforeResume: 3,
      result: () => ({ ...response({ incomplete: { reason: 'fail_on_ask' } }, 1), stderr: 'permission: shell, denied\n' }) },
  ])('logs $what and resumes the same attempt', async ({ result, message, callsBeforeResume = 1 }) => {
    failUntil = 1;
    captureOverride = result;
    expect(await hunt()).toEqual([]);
    const logFile = readdirSync(join(root, 'runs')).find((file) => file.endsWith('-hunt.log')) ?? '';
    expect(readFileSync(join(root, 'runs', logFile), 'utf8')).toContain(message);
    expect(prompts()).toHaveLength(callsBeforeResume);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    captureOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }] }]);
    expect(prompts()).toHaveLength(callsBeforeResume + 1);
    expect(prompts().at(-1)).toBe(prompts()[0]);
    if (callsBeforeResume === 3) expect(prompts()[1]).toContain('Reminder: Permission denied for shell.');
  });

  it('keeps a completed first attempt when the retry hits an infrastructure error', async () => {
    failUntil = 2;
    captureOverride = (call) => call === 1 ? response({ outcome: { status: 'completed' }, final_text: 'No changes made.' })
      : response({ outcome: { status: 'cancelled' } }, 75);
    expect(await hunt()).toEqual([]);
    captureOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }, { number: 2 }] }]);
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toBe(prompts()[1]);
    expect(prompts()[2]).toContain('failed the writer check');
  });

  it('preserves and retries a verified decision after an interrupted outcome replacement', async () => {
    const output = join(settings.stateDir, 'outcomes.jsonl');
    const previous = '{"key":"prior"}\n';
    writeFileSync(output, previous);
    mkdirSync(`${output}.tmp`);
    expect(await hunt()).toEqual([]);
    expect(readFileSync(output, 'utf8')).toBe(previous);
    rmSync(`${output}.tmp`, { recursive: true });
    writeFileSync(`${output}.tmp`, '{"torn":');
    expect(await hunt()).toMatchObject([{ verdict: 'approved' }]);
    expect(outcomeLines()).toHaveLength(2);
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(1);
    expect(verifyLedger(settings.stateDir).count).toBe(1);
  });

  const cancelled = { outcome: { status: 'cancelled' }, incomplete: { reason: 'cancelled' }, exit_classification: 'cancelled' };

  it.each([true, false])('defers a timed-out Writer (partial edits: %s) without recording an attempt', async (partial) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      failUntil = partial ? 0 : 1;
      captureOverride = () => {
        vi.advanceTimersByTime(180_000);
        return response(cancelled, 143);
      };
      const report = vi.fn<(items: Unfinished[]) => void>();
      expect(await runHunt(root, settings, 1, runner, report)).toEqual([]);
      expect(report).toHaveBeenCalledWith([{ key: survivor.key, error: 'timed out' }]);
      expect(prompts()).toHaveLength(1);
      expect(edited).toBe(false);
      expect(reviews()).toHaveLength(0);
      expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
      captureOverride = undefined;
      expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }] }]);
      expect(prompts()).toHaveLength(2);
      expect(prompts()[1]).toBe(prompts()[0]);
      expect(outcomeLines()).toHaveLength(1);
      expect(verifyLedger(settings.stateDir).count).toBe(1);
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
      expect(await hunt()).toEqual([]);
      expect(prompts()).toHaveLength(1);
      expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
      captureOverride = undefined;
      expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }] }]);
      expect(prompts()[1]).toBe(prompts()[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { status: 'incomplete', code: 1 }, { status: 'completed', code: 0 },
  ])('leaves a capped Writer with no edit unfinished even with a $status claim', async ({ status, code }) => {
    failUntil = 1;
    captureOverride = () => response({ outcome: { status }, incomplete: { reason: 'step_limit' },
      final_text: 'EQUIVALENT: Same documented behavior.' }, code);
    const report = vi.fn<(items: Unfinished[]) => void>();
    const onResult = vi.fn().mockResolvedValue(undefined);
    expect(await runHunt(root, settings, 1, runner, report, { onResult })).toEqual([]);
    const reason = 'Writer stopped early: Tirion reached --max-model-requests without changing files.';
    expect(report).toHaveBeenCalledWith([{ key: survivor.key, error: reason }]);
    expect(onResult).toHaveBeenCalledWith(survivor.key, 'request', reason, 'writer', reason);
    expect(reviews()).toHaveLength(0);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    captureOverride = undefined;
    expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }] }]);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toBe(prompts()[0]);
  });

  it.each([
    ['EQUIVALENT', 'equivalent', 'medium'], ['UNREALISTIC', 'unrealistic', 'medium'],
  ] as const)('records %s plus the reason without retries or verification', async (marker, verdict, effort) => {
    failUntil = 2;
    const explanation = 'The two branches produce the same documented value.\nHere is why.';
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: `${marker}: ${explanation}` });
    expect(await hunt()).toMatchObject([{ verdict, explanation, attempts: [{ number: 1, verification: null }] }]);
    await hunt();
    expect(prompts()).toHaveLength(1);
    expect(calls.filter(({ args }) => args.includes('vitest')).map(({ args }) => args.find((arg) => arg.startsWith('--outputFile='))))
      .toEqual([expect.stringMatching(/^--outputFile=/)]);
    expect(outcomeLines()).toHaveLength(1);
    expect(outcomeLines()[0]).toContain(JSON.stringify(explanation));
    expect(reviews()).toHaveLength(1);
    expect(reviews()[0]?.args).toEqual(expect.arrayContaining(['--reasoning-effort', effort, '--mode', 'ask', '--access', 'manual']));
    expect(reviews()[0]?.args[1]).toContain(explanation.replaceAll('\n', '\n    '));
    const writerArgs = calls.find(({ tirionRole }) => tirionRole === 'writer')?.args ?? [];
    expect(writerArgs[writerArgs.indexOf('--reasoning-effort') + 1]).toBe('medium');
    expect(existsSync(join(settings.stateDir, 'approved'))).toBe(false);
  });

  it.each(['', '\n```ts\n  \n```', '\n```ts\nadd(1, 2);'])('rejects a bug claim without a complete code example (%j)', async (example) => {
    failUntil = 2;
    captureOverride = (call) => response({ outcome: { status: 'completed' },
      final_text: `POSSIBLE BUG: ${call === 1 ? `The docs say “returns the sum”.${example}` : bugExplanation}` });
    reviewOverride = () => bugDecision;
    const [outcome] = await hunt();
    expect(outcome).toMatchObject({ verdict: 'bug', attempts: [
      { number: 1, verification: { verdict: 'rejected', failedCheck: 'writer' } }, { number: 2, verification: null },
    ] });
    expect(outcome?.attempts[0]?.verification?.evidence).toContain('missing a code example');
    expect(prompts()[1]).toContain('missing a code example');
    expect(reviews()).toHaveLength(1);
  });

  it('reviews a fenced example after a long explanation without changing the explanation', async () => {
    failUntil = 2;
    const explanation = `${'````ts\nexample()\n'.repeat(10_000)}${bugExplanation}`;
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: ` \nPOSSIBLE BUG:\t\n${explanation}\n ` });
    reviewOverride = () => bugDecision;
    const [outcome] = await hunt();
    expect(outcome?.verdict).toBe('bug');
    expect(outcome?.attempts[0]).toMatchObject({ claim: { explanation }, reproduction: { exitCode: 1, output: 'adds: AssertionError: expected -1 to be 3' } });
    expect(reviews()[0]?.args).toContain('high');
    expect(prompts()).toHaveLength(1);
    expect(reviews()).toHaveLength(1);
  });

  it('stores only the relative Vitest paths in the bug reproduction and proof ledger', async () => {
    failUntil = 2;
    reproductionPaths = true;
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: `POSSIBLE BUG: ${bugExplanation}` });
    reviewOverride = () => bugDecision;
    const [outcome] = await hunt();
    const run = calls.find(({ cwd, args }) => cwd.includes('gs-repro-') && args.includes('--reporter=default'));
    expect(run).toBeDefined();
    const packageSuffix = join('pkgs', 'core');
    const separator = packageSuffix.charAt(4);
    const output = 'adds: AssertionError: expected -1 to be 3\n    at <temp copy>/pkgs/core/src/add/test.ts:2:3\n' +
      ` RUN  v5.0.1 <temp copy>${separator}${packageSuffix}`;
    expect(outcome?.attempts[0]?.reproduction?.output).toBe(output);
    expect(outcomeLines().join('\n')).not.toContain('gs-repro-');
    const entry = verifyLedger(settings.stateDir, {}).entries[0];
    expect(parseOmegaProofReceipt(entry?.decision.metadata?.evidenceProofReceipt).metadata)
      .toMatchObject({ reproductions: [{ output }] });
  });

  it.each(['process.env.TZ', 'readFileSync(".env")', 'readFileSync("../outside.txt")'])('never runs a reproduction that reads %s', async (source) => {
    failUntil = 2;
    const example = bugExplanation.replace('it("adds",', `import { readFileSync } from "node:fs";\n${source};\nit("adds",`);
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: `POSSIBLE BUG: ${example}` });
    const [outcome] = await hunt();
    expect(outcome).toMatchObject({ verdict: 'stubborn', attempts: [{ verification: { verdict: 'rejected' } }, { verification: { verdict: 'rejected' } }] });
    expect(reviews()).toHaveLength(0);
    expect(calls.some(({ cwd }) => cwd.includes('gs-repro-'))).toBe(false);
  });

  it.each(['passes', 'load-error'] as const)('does not report a bug when the reproduction %s', async (result) => {
    reproduction = result;
    failUntil = 2;
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: `POSSIBLE BUG: ${bugExplanation}` });
    const [outcome] = await hunt();
    expect(outcome?.verdict).toBe(result === 'passes' ? 'not-reproduced' : 'stubborn');
    expect(reviews()).toHaveLength(0);
    const entry = verifyLedger(settings.stateDir, {}).entries[0];
    const receipt = parseOmegaProofReceipt(entry?.decision.metadata?.evidenceProofReceipt);
    const runs = result === 'passes' ? 1 : 2;
    expect(receipt.metadata).toMatchObject({ reproductions: Array.from({ length: runs }, () => ({ exitCode: result === 'passes' ? 0 : 1,
      result: result === 'passes' ? 'not-reproduced' : 'invalid' })) });
    expect(calls.filter(({ command, cwd }) => command === 'npx' && cwd.includes('gs-repro-')).every(({ cwd }) => !existsSync(cwd))).toBe(true);
  });

  it.each([true, false])('retries an incomplete bug verdict once (retry succeeds: %s)', async (valid) => {
    failUntil = 2;
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: `POSSIBLE BUG: ${bugExplanation}` });
    reviewOverride = (call) => valid && call === 2 ? bugDecision : reviewReply('bug');
    const [outcome] = await hunt();
    expect(outcome?.verdict).toBe(valid ? 'bug' : 'needs-maintainer');
    if (!valid) expect(outcome?.explanation).toBe("the reviewer's verdict was incomplete");
    expect(reviews()).toHaveLength(2);
    expect(reviews()[1]?.args[1]).toContain('Your previous verdict was incomplete');
    expect(reviews()[0]?.args[1]).toContain('upstream not checked');
    expect(reviews()[0]?.args[1]).toContain('AssertionError: expected -1 to be 3');
    expect(await hunt()).toEqual([outcome]);
    expect(reviews()).toHaveLength(2);
  });

  it('lets the Verifier decide when an edit accompanies a claim', async () => {
    captureOverride = () => response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: Not a real claim.' });
    expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ verification: { verdict: 'accepted' } }] }]);
    expect(prompts()).toHaveLength(1);
  });

  it('continues after an infrastructure failure and replays completed work on same-night restart', async () => {
    const next = { ...survivor, key: survivorKey({ ...survivor, endColumn: 6 }), endColumn: 6 };
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ target: 'date-fns', sha, survivors: [survivor, next] }));
    edited = false;
    captureOverride = (call) => {
      if (call === 1) throw new Error('launch failed');
      edited = false;
      return response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: unchanged.' });
    };
    const run = () => runHunt(root, settings, 2, runner);
    expect(await run()).toMatchObject([{ key: next.key, verdict: 'equivalent' }]);
    expect(await run()).toMatchObject([{ key: next.key }, { key: survivor.key, verdict: 'equivalent' }]);
    expect(prompts()).toHaveLength(3);
    const nights = readdirSync(join(root, 'runs')).filter((file) => file.startsWith('night-'));
    expect(nights).toHaveLength(1);
    const log = readFileSync(join(root, 'runs', nights[0] ?? ''), 'utf8');
    expect(log).toMatch(/UTC[+-]\d\d:\d\d/);
    expect(log).toMatch(/system +picked up again, \d+ finished steps kept/);
    expect(log).toMatch(/writer +add 10:4/);
    expect(log).not.toContain(shortHash(survivor.replacement));
  });

  it('stops after three consecutive infrastructure failures, resetting the streak on completed work', async () => {
    const survivors = Array.from({ length: 7 }, (_, index) => {
      const item = { ...survivor, endColumn: 5 + index };
      return { ...item, key: survivorKey(item) };
    });
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ target: 'date-fns', sha, survivors }));
    captureOverride = (call) => {
      if (call !== 3) throw new Error('launch failed');
      edited = false;
      return response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: unchanged.' });
    };
    await expect(runHunt(root, settings, 7, runner)).rejects.toMatchObject({
      exitCode: 75, outcomes: [{ key: survivors[2]?.key, verdict: 'equivalent' }],
    });
    expect(prompts()).toHaveLength(6);
    expect(outcomeLines()).toHaveLength(1);
    expect(outcomeLines()[0]).toContain(survivors[2]?.key);
  });

  it('gets past three repeat infrastructure failures across restarts', async () => {
    const survivors = Array.from({ length: 4 }, (_, index) => {
      const item = { ...survivor, line: 10 + index, endLine: 10 + index };
      return { ...item, key: survivorKey(item) };
    });
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors }));
    captureOverride = (call) => {
      if (!prompts()[call - 1]?.includes('line 13')) throw new Error('persistent launch failure');
      edited = false;
      return response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: unchanged.' });
    };
    const report = vi.fn<(items: Unfinished[]) => void>();
    await expect(runHunt(root, settings, 4, runner, report)).rejects.toMatchObject({ exitCode: 75 });
    expect(report.mock.lastCall?.[0].map(({ key }) => key)).toEqual(survivors.map(({ key }) => key));
    expect(report.mock.lastCall?.[0].slice(0, 3).map(({ error }) => error)).toEqual(
      Array<unknown>(3).fill(expect.stringContaining('persistent launch failure')));
    expect(await runHunt(root, settings, 1, runner, report)).toMatchObject([{ key: survivors[3]?.key }]);
    expect(report.mock.lastCall?.[0]).toHaveLength(3);
  });

  it('leaves the same attempt unfinished if the exact mutant is missing', async () => {
    missingMutant = true;
    expect(await hunt()).toEqual([]);
    expect(existsSync(join(settings.stateDir, 'outcomes.jsonl'))).toBe(false);
    missingMutant = false;
    expect(await hunt()).toMatchObject([{ verdict: 'approved', attempts: [{ number: 1 }] }]);
    expect(prompts()).toHaveLength(1);
    expect(calls.filter(({ args }) => args[0] === 'apply')).toHaveLength(1);
  });

  it('does not re-hunt completed work if the prompt is checked out with CRLF', async () => {
    const original = await hunt();
    writeFileSync(templatePath(), readFileSync(templatePath(), 'utf8').replace(/\r?\n/g, '\r\n'));
    expect(await hunt()).toEqual(original);
    expect(prompts()).toHaveLength(1);
  });

  it('uses a fresh attempt and outcome identity when the template changes, and replays an unchanged template', async () => {
    const oldHash = promptHash();
    const oldIdentity = identity();
    expect(await hunt()).toMatchObject([{ promptHash: oldHash, verdict: 'approved' }]);
    writeFileSync(templatePath(), readFileSync(templatePath(), 'utf8') + '\nTry another strategy.\n');
    expect(promptHash()).not.toBe(oldHash);
    expect(await hunt()).toMatchObject([{ promptHash: promptHash(), verdict: 'approved', attempts: [{ number: 1 }] }]);
    await hunt();
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('Try another strategy.');
    for (const key of [oldIdentity, identity()]) {
      expect(existsSync(join(attemptDirectory(settings.stateDir, key, 1), 'stdout.json'))).toBe(true);
      expect(existsSync(join(settings.stateDir, 'approved', settings.target, sha, `${encodeURIComponent(key)}.patch`))).toBe(true);
    }
    expect(outcomeLines()).toHaveLength(2);
    expect(calls.filter(({ args }) => args[0] === 'clone')).toHaveLength(1);
  });

  it('rekeys a legacy summary and rebuilds its multiline excerpts from the checkout', async () => {
    const legacy = { ...survivor, endLine: 11, endColumn: 2, originalLine: 'truncated', mutatedLine: 'truncated',
      key: `src/add/index.ts:10:4:ArithmeticOperator:${shortHash(survivor.replacement)}` };
    const source = join(settings.stateDir, 'work', 'date-fns', 'writer', 'pkgs', 'core', 'src', 'add');
    mkdirSync(source, { recursive: true });
    mkdirSync(join(settings.stateDir, 'work', 'date-fns', 'writer', '.git'));
    writeFileSync(join(source, 'index.ts'), '\n'.repeat(9) + 'abc def\n x;\n');
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ target: 'date-fns', sha, survivors: [legacy] }));
    captureOverride = () => {
      edited = false;
      return response({ outcome: { status: 'completed' }, final_text: 'EQUIVALENT: unchanged.' });
    };
    expect(await hunt()).toMatchObject([{ key: survivorKey(legacy), verdict: 'equivalent' }]);
    expect(prompts()[0]).toContain('    abc def\n     x;');
    expect(prompts()[0]).toContain('    abc-x;');
    expect(prompts()[0]).not.toContain('truncated');
  });

  it('publishes a replayed finalization without appending a duplicate line', () => {
    const outcome: Outcome = { key: survivor.key, sha, target: 'date-fns', promptHash: promptHash(), verdict: 'stubborn', attempts: [], review: null };
    const oldLines = ['null', 'unreadable legacy record'];
    writeFileSync(join(settings.stateDir, 'outcomes.jsonl'), oldLines.join('\n'));
    publishOutcome(settings.stateDir, outcome, undefined);
    publishOutcome(settings.stateDir, outcome, undefined);
    expect(outcomeLines()).toEqual([...oldLines, JSON.stringify(outcome)]);
  });
});
