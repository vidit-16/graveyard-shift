import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import type { Effort, ModelSettings } from './config.js';
import { TIRION_TIMEOUT_SECONDS, type TirionRole } from './crew.js';
import type { CaptureRunner } from './scout/runner.js';

export type TirionReply = {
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

export type TirionRun = {
  reply: TirionReply;
  status: string;
  limit: '--timeout' | '--max-model-requests' | null;
  diagnostic: string;
};

export function parseTirionResult(stdout: string, execution?: { code: number | null; elapsedMs: number }): TirionRun {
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
    reply: {
      answer: typeof result.final_text === 'string' ? result.final_text : null,
      tokens,
      subscription_covered_usd_micros: typeof covered === 'number' ? covered : result.subscription_covered_usd_micros ?? null,
    },
    status, limit,
    diagnostic: [status, ...new Set(reasons.filter(Boolean)), result.error].filter(Boolean).join(': ').slice(0, 1000),
  };
}

export async function callTirion(runner: Pick<CaptureRunner, 'capture'>, command: string, role: TirionRole,
  model: ModelSettings, effort: Effort, cwd: string, outputDir: string, prompt: string): Promise<TirionRun> {
  mkdirSync(outputDir, { recursive: true });
  const started = performance.now();
  const { stdout, stderr, code } = await runner.capture({
    command, tirionRole: role,
    args: ['-p', prompt, '--build-provider-profile', model.profile, '--build-base-model', model.model,
      '--reasoning-effort', effort, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask',
      ...(role === 'reviewer' ? ['--mode', 'ask', '--access', 'manual'] : ['--access', 'workspace']),
      '--timeout', String(TIRION_TIMEOUT_SECONDS), '--max-model-requests', '12', '--no-subagents', '--ephemeral', '-C', cwd],
    cwd,
  }).catch((error: unknown) => {
    throw new Error(`Could not start Tirion (${command}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
  const elapsedMs = performance.now() - started;
  writeFileSync(join(outputDir, 'stdout.json'), stdout);
  writeFileSync(join(outputDir, 'stderr.log'), stderr);
  if (code === 75) throw new Error('Tirion lost its provider connection (exit 75); this attempt can be resumed.');
  try {
    return parseTirionResult(stdout, { code, elapsedMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = stderr.trim().slice(-1000);
    throw new Error(`${message}${detail ? ` ${detail}` : ''}`, { cause: error });
  }
}
