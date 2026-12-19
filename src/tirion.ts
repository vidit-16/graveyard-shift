import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import type { Effort, ModelSettings } from './config.js';
import { TIRION_TIMEOUT_SECONDS, type PlanRole, type TirionRole } from './crew.js';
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
  usage_limit?: { reason?: string; reset_at?: string | number };
  reset_at?: string | number;
};

export type TirionRun = {
  reply: TirionReply;
  status: string;
  limit: '--timeout' | '--max-model-requests' | null;
  diagnostic: string;
  model?: string;
  usageLimit?: { reason: string; resetAt: number | null };
};

export type TirionErrorDetails = { code: number | null; stdout: string; stderr: string };

export class ModelInterruption extends Error {
  constructor(readonly kind: 'provider' | 'timeout' | 'deadline', message: string, readonly details?: TirionErrorDetails, readonly role?: TirionRole) {
    super(message);
  }
}

export function safeModelError(message: string): string {
  let text = message;
  const optedIn = new Set(process.env.GS_TIRION_ENV?.toLowerCase().split(',').map((name) => name.trim()));
  const secrets = Object.entries(process.env).flatMap(([name, value]) =>
    value && (optedIn.has(name.toLowerCase()) || /token|secret|password|credential|key|auth/i.test(name)) ? [value] : []);
  for (const value of secrets.sort((a, b) => b.length - a.length)) text = text.replaceAll(value, '[redacted]');
  return text.replace(/(\b(?:Bearer|Basic)\s+)[^\s,;"']+/gi, '$1[redacted]')
    .replace(/(\b(?:[\w-]*(?:token|secret|password|credential|api[_-]?key)|authorization)["']?\s*[=:]\s*["']?)[^\s,;"'&]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:sk-[\w-]+|gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '[redacted]');
}

export type PlanCall = (role: PlanRole, primary: ModelSettings, run: (model: ModelSettings) => Promise<TirionRun>,
  forbidden?: string, reset?: () => Promise<void>) => Promise<TirionRun>;

const planReasons = new Set(['usage_limit', 'usage_limit_exceeded', 'subscription_limit', 'plan_limit', 'quota_exceeded', 'rate_limit', 'rate_limited']);

function resetTime(value: string | number | undefined): number | null {
  const timestamp = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value ?? '');
  return Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15 ? timestamp : null;
}

function resetInText(text: string) {
  const position = ['resets at ', 'reset at '].map((marker) => {
    const index = text.indexOf(marker);
    return index === -1 ? -1 : index + marker.length;
  }).find((index) => index >= 0);
  if (position === undefined) return null;
  return resetTime(/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})/.exec(text.slice(position))?.[0]);
}

function usageLimit(result: ResultEnvelope, reasons: (string | undefined)[]) {
  const text = [result.error, ...reasons].filter(Boolean).join(' ').toLowerCase();
  if (!result.usage_limit && !reasons.some((reason) => planReasons.has(reason ?? '')) &&
      !['usage limit', 'subscription limit', 'plan limit', 'quota exceeded', 'rate limit exceeded'].some((phrase) => text.includes(phrase))) return undefined;
  const reason = result.usage_limit?.reason;
  return { reason: typeof reason === 'string' ? reason : 'provider usage limit', resetAt: resetTime(result.usage_limit?.reset_at ?? result.reset_at) ?? resetInText(text) };
}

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
  const usage = usageLimit(result, reasons);
  return {
    ...(usage ? { usageLimit: usage } : {}),
    reply: {
      answer: typeof result.final_text === 'string' ? result.final_text : null,
      tokens,
      subscription_covered_usd_micros: typeof covered === 'number' ? covered : result.subscription_covered_usd_micros ?? null,
    },
    status, limit,
    diagnostic: [status, ...new Set(reasons.filter(Boolean)), result.error].filter(Boolean).join(': '),
  };
}

export async function callTirion(runner: Pick<CaptureRunner, 'capture'>, command: string, role: TirionRole,
  model: ModelSettings, effort: Effort, cwd: string, outputDir: string, prompt: string): Promise<TirionRun> {
  mkdirSync(outputDir, { recursive: true });
  const started = performance.now();
  let execution: Awaited<ReturnType<CaptureRunner['capture']>>;
  try {
    execution = await runner.capture({
      command, tirionRole: role,
      args: ['-p', prompt, '--build-provider-profile', model.profile, '--build-base-model', model.model,
        '--reasoning-effort', effort, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask',
        ...(role === 'writer' ? ['--access', 'workspace'] : ['--mode', 'ask', '--access', 'manual']),
        '--timeout', String(TIRION_TIMEOUT_SECONDS), '--max-model-requests', '12', '--no-subagents', '--ephemeral', '-C', cwd],
      cwd,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ModelInterruption('provider', safeModelError(`Could not start Tirion (${command}): ${message}`), { code: null, stdout: '', stderr: message }, role);
  }
  const { stdout, stderr, code, signal, cutOff: workerCutOff } = execution;
  const elapsedMs = performance.now() - started;
  writeFileSync(join(outputDir, 'stdout.json'), stdout);
  writeFileSync(join(outputDir, 'stderr.log'), stderr);
  const details = { code, stdout: stdout.slice(-65536), stderr: stderr.slice(-65536) };
  const interrupted = (kind: 'provider' | 'timeout', reason: string) => new ModelInterruption(kind,
    safeModelError([reason, signal ?? (code === 0 ? '' : `exit ${String(code)}`), stderr.trim()].filter(Boolean).join(': ')), details, role);
  const cutOff = workerCutOff || signal !== null || [124, 130, 137, 143].includes(code ?? 0);
  let result: TirionRun;
  try { result = parseTirionResult(stdout, { code, elapsedMs }); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw interrupted(workerCutOff || (code !== 75 && cutOff) ? 'timeout' : 'provider', [message, stdout.trim()].filter(Boolean).join(': '));
  }
  if (code !== 75 && result.limit === '--max-model-requests') return result;
  if (workerCutOff) throw interrupted('timeout', result.diagnostic);
  if (code === 75 || result.usageLimit) throw interrupted('provider', [result.diagnostic, result.usageLimit?.reason].filter(Boolean).join(': '));
  if (result.status === 'cancelled' || result.limit === '--timeout' || cutOff) throw interrupted('timeout', result.diagnostic);
  if (code !== 0 || result.status !== 'completed' || !result.reply.answer?.trim()) {
    throw interrupted('provider', result.status === 'completed' && !result.reply.answer?.trim() ? 'Tirion returned an empty answer' : result.diagnostic);
  }
  return result;
}
