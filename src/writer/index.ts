import { mkdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import type { HuntSettings } from '../config.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';

import { TIRION_TIMEOUT_SECONDS } from '../crew.js';

export interface Failure {
  failedCheck: string;
  evidence: string;
}

export function testFileFor(file: string): string {
  return posix.join(posix.dirname(file), 'test.ts');
}

export function buildPrompt(template: string, project: string, survivor: Survivor, testCommand: string,
  retry?: Failure, platform = process.platform): string {
  const values: Record<string, string> = {
    project, file: survivor.file, line: String(survivor.line),
    'line range': survivor.line === survivor.endLine ? `line ${String(survivor.line)}`
      : `lines ${String(survivor.line)}–${String(survivor.endLine)}`,
    'original line': survivor.originalLine, 'mutated line': survivor.mutatedLine,
    'test file': testFileFor(survivor.file),
    'test command': platform === 'win32' ? testCommand.replace(/^npx(?=\s|$)/, 'npx.cmd') : testCommand,
  };
  const text = template.replaceAll('\r\n', '\n').trimEnd();
  const parts: string[] = [];
  let copied = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{{', cursor);
    if (start === -1) break;
    const end = text.indexOf('}', start + 2);
    if (end === -1) break;
    // An opener before this first brace cannot match unless it closes here.
    cursor = end + 1;
    if (end === start + 2 || text[cursor] !== '}') continue;
    cursor++;
    const key = text.slice(start + 2, end);
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined) continue;
    const prefix = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
    const indent = /^ +$/.test(prefix) ? prefix : '';
    parts.push(text.slice(copied, start), value.replaceAll('\n', `\n${indent}`));
    copied = cursor;
  }
  parts.push(text.slice(copied));
  const prompt = parts.join('');
  return retry ? `${prompt}\n\nThe previous attempt failed the ${retry.failedCheck} check.\nEvidence:\n${retry.evidence}` : prompt;
}

export type WriterResult = {
  answer: string | null;
  tokens: JsonObject | null;
  subscription_covered_usd_micros: number | null;
};

type ResultEnvelope = {
  final_text?: string;
  outcome?: { status?: string; reason?: string };
  incomplete?: { reason?: string };
  exit_classification?: string;
  error?: string;
  usage?: { session?: JsonObject };
  subscription_covered_usd_micros?: number;
};

export type WriterRun = {
  writer: WriterResult;
  status: string;
  limit: '--timeout' | '--max-model-requests' | null;
  diagnostic: string;
};

export function parseWriterResult(stdout: string, execution?: { code: number | null; elapsedMs: number }): WriterRun {
  const start = stdout.indexOf('{');
  if (start === -1) throw new Error('Tirion returned no parseable result JSON.');
  let result: ResultEnvelope | null;
  try { result = JSON.parse(stdout.slice(start)) as ResultEnvelope | null; } catch (error) {
    throw new Error('Tirion returned no parseable result JSON.', { cause: error });
  }
  const outcome = result?.outcome;
  const status = outcome?.status;
  if (!result || !outcome || typeof status !== 'string' || status === '') throw new Error('Tirion result JSON has no outcome status.');
  const tokens = result.usage?.session ?? null;
  const reasons = [outcome.reason, result.incomplete?.reason, result.exit_classification];
  // Tirion reports the same cancellation for a timeout as for an external termination.
  const timedOut = status === 'cancelled' && execution?.code === 143 &&
    execution.elapsedMs >= TIRION_TIMEOUT_SECONDS * 1000 * 0.95;
  const limit = timedOut ? '--timeout'
    : reasons.some((reason) => reason === 'step_limit' || reason === 'max_model_requests' || reason === 'max_turn_requests')
      ? '--max-model-requests' : null;
  const covered = tokens?.subscription_covered_usd_micros;
  return {
    writer: {
      answer: typeof result.final_text === 'string' ? result.final_text : null,
      tokens,
      subscription_covered_usd_micros: typeof covered === 'number' ? covered : result.subscription_covered_usd_micros ?? null,
    },
    status, limit,
    diagnostic: [status, ...new Set(reasons.filter(Boolean)), result.error].filter(Boolean).join(': ').slice(0, 1000),
  };
}

export async function writeTest(runner: Pick<CaptureRunner, 'capture'>, settings: HuntSettings, packageDir: string,
  attemptDir: string, prompt: string): Promise<WriterRun> {
  mkdirSync(attemptDir, { recursive: true });
  const started = performance.now();
  const { stdout, stderr, code } = await runner.capture({
    command: settings.tirionBin,
    args: ['-p', prompt, '--build-provider-profile', settings.writer.profile, '--build-base-model', settings.writer.model,
      '--reasoning-effort', settings.effort, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask',
      '--access', 'workspace', '--timeout', String(TIRION_TIMEOUT_SECONDS), '--max-model-requests', '12', '--no-subagents', '--ephemeral', '-C', packageDir],
    cwd: packageDir,
    tirionRole: 'writer',
  }).catch((error: unknown) => {
    throw new Error(`Could not start Tirion (${settings.tirionBin}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
  const elapsedMs = performance.now() - started;
  writeFileSync(join(attemptDir, 'stdout.json'), stdout);
  writeFileSync(join(attemptDir, 'stderr.log'), stderr);
  if (code === 75) throw new Error('Tirion lost its provider connection (exit 75); this attempt can be resumed.');
  try {
    return parseWriterResult(stdout, { code, elapsedMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = stderr.trim().slice(-1000);
    throw new Error(`${message}${detail ? ` ${detail}` : ''}`, { cause: error });
  }
}
