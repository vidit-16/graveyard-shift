import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import type { Effort, ModelSettings } from './config.js';
import { TIRION_TIMEOUT_SECONDS, tirionTimeout, type PlanRole, type TirionRole } from './crew.js';
import type { ReviewWork } from './night/attention.js';
import { oneLine } from './scout/log.js';
import type { CaptureRunner } from './scout/runner.js';
import { makeTempDir } from './temp-dir.js';
import { parseRefusals, permissionHooks, refusalLabel, refusalMessage, retryMessage } from './permission.js';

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
  constructor(readonly kind: 'provider' | 'timeout' | 'deadline' | 'permission' | 'request', message: string,
    readonly details?: TirionErrorDetails, readonly role?: TirionRole, readonly resetAt?: number | null, readonly selected?: ModelSettings) {
    super(message);
  }
}

export function redactSignInFile(message: string): string {
  const prefix = /\bNo ChatGPT sign-in at /gi;
  const boundaries = /[^\S\r\n]+|[·"\r\n]/g;
  const signInAgain = /\s*sign in again\b/iy;
  const parts: string[] = [];
  let copied = 0;
  for (let match = prefix.exec(message); match; match = prefix.exec(message)) {
    const start = prefix.lastIndex;
    if (start === message.length || message[start] === '\r' || message[start] === '\n') continue;
    // The original match consumed at least one path character. Then scan
    // whole whitespace runs, leaving the whitespace before a delimiter intact.
    boundaries.lastIndex = start + 1;
    let end = message.length;
    for (let boundary = boundaries.exec(message); boundary; boundary = boundaries.exec(message)) {
      const at = /[·"\r\n]/.test(boundary[0]) ? boundary.index : boundaries.lastIndex;
      const char = message[at];
      signInAgain.lastIndex = at + 1;
      if (char === '"' || char === '\r' || char === '\n' || (char === '·' && signInAgain.test(message))) {
        end = boundary.index;
        break;
      }
    }
    parts.push(message.slice(copied, start), '<sign-in file>');
    copied = prefix.lastIndex = end;
  }
  return parts.length ? parts.join('') + message.slice(copied) : message;
}

export function safeModelError(message: string): string {
  const secrets = Object.entries(process.env).flatMap(([name, value]) =>
    value && value.length >= 8 && /token|key|secret|password/i.test(name) ? [value] : []);
  const literals = [...new Set(secrets)].sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const formats = /(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/.source;
  const wholeSecret = `(?<![\\w-])(?:${[...literals, formats].join('|')})(?![\\w-])`;
  return redactSignInFile(message).replace(new RegExp(wholeSecret, 'g'), '[redacted]')
    .replace(/(\b(?:Bearer|Basic)[ \t]+)[\w.+/~=-]{8,}/gi, '$1[redacted]');
}

export type PlanCall = {
  (role: PlanRole, primary: ModelSettings, run: (model: ModelSettings, permissionRetry?: string) => Promise<TirionRun>,
    forbidden?: string, reset?: () => Promise<void>, context?: { id: string; readyAt?: number; review?: ReviewWork; previousStop?: string }): Promise<TirionRun>;
  hasTime?: () => boolean;
  activeTime?: () => number;
  checkWriter?: () => Promise<void>;
};

export const folderReminder = 'Everything you need is in this folder, including read-only copies of related packages in .graveyard-reference/ when present. Use relative paths and never search outside this folder.';

export type PermissionLog = (role: TirionRole, message: string) => void;
export type CallOptions = {
  references?: ((cwd: string) => Promise<() => void>) | undefined;
  logPermission?: PermissionLog | undefined;
  previousStop?: string | undefined;
};

export async function retryPermission<T>(run: (permissionRetry?: string) => Promise<T>, reset?: () => Promise<void>, previousStop?: string): Promise<T> {
  if (previousStop) return run(previousStop);
  try { return await run(); }
  catch (error) {
    if (!(error instanceof ModelInterruption && error.kind === 'permission')) throw error;
    await reset?.();
    return run(error.message);
  }
}

const planReasons = new Set(['usage_limit', 'usage_limit_exceeded', 'subscription_limit', 'plan_limit', 'quota_exceeded', 'rate_limit', 'rate_limited']);

function resetTime(value: string | number | undefined): number | null {
  const timestamp = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value ?? '');
  return Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15 ? timestamp : null;
}

function textAfter(text: string, markers: readonly string[]) {
  const marker = markers.find((value) => text.includes(value));
  return marker === undefined ? '' : text.slice(text.indexOf(marker) + marker.length);
}

/** Reads "resets at <ISO time>", "resets in 3d 20h (<local date and time>)" and "resets in 3d 20h"; only a time still to come counts. */
function resetInText(text: string) {
  const now = Date.now();
  const at = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})/.exec(textAfter(text, ['resets at ', 'reset at ']))?.[0];
  const rest = textAfter(text, ['resets in ', 'reset in ']);
  const [, date = '', clock = ''] = /^[^()]{0,40}\((\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}(?::\d{2})?)\)/.exec(rest) ?? [];
  const local = new Date(`${date}T${clock}`);
  // JavaScript turns 30 February into 2 March; such a date is invalid here.
  const bracket = local.getDate() === Number(date.slice(8)) ? local.getTime() : null;
  const [, days, hours, minutes] = /^(?:(\d{1,4})d ?)?(?:(\d{1,4})h ?)?(?:(\d{1,4})m)?(?![a-z\d]| \d)/i.exec(rest) ?? [];
  const length = ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60_000;
  return [resetTime(at), bracket, now + length].find((time) => time !== null && time > now) ?? null;
}

function usageLimit(result: ResultEnvelope, reasons: (string | undefined)[]) {
  const text = [result.error, ...reasons].filter(Boolean).join(' ').toLowerCase();
  if (!result.usage_limit && !reasons.some((reason) => planReasons.has(reason ?? '')) &&
      !['usage limit', 'subscription limit', 'plan limit', 'quota exceeded', 'rate limit exceeded'].some((phrase) => text.includes(phrase))) return undefined;
  const reason = result.usage_limit?.reason;
  return { reason: typeof reason === 'string' ? reason : 'provider usage limit', resetAt: resetTime(result.usage_limit?.reset_at ?? result.reset_at) ?? resetInText(text) };
}

function parseEnvelope(stdout: string): ResultEnvelope | null {
  const start = stdout.indexOf('{');
  if (start === -1) throw new Error('Tirion returned no parseable result JSON.');
  try { return JSON.parse(stdout.slice(start)) as ResultEnvelope | null; } catch (error) {
    throw new Error('Tirion returned no parseable result JSON.', { cause: error });
  }
}

export function parseTirionResult(stdout: string, execution?: { code: number | null; elapsedMs: number }): TirionRun {
  return interpretResult(parseEnvelope(stdout), execution);
}

function interpretResult(result: ResultEnvelope | null, execution?: { code: number | null; elapsedMs: number; timeout?: number }): TirionRun {
  const outcome = result?.outcome;
  const status = outcome?.status;
  if (!result || !outcome || typeof status !== 'string' || status === '') throw new Error('Tirion result JSON has no outcome status.');
  const tokens = result.usage?.session ?? null;
  const reasons = [outcome.reason, result.incomplete?.reason, result.exit_classification];
  // Tirion reports the same cancellation for a timeout as for an external termination.
  const timedOut = status === 'cancelled' && execution?.code === 143 &&
    execution.elapsedMs >= (execution.timeout ?? TIRION_TIMEOUT_SECONDS) * 1000 * 0.95;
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

function reasonLines(text: string): string[] {
  return text.split(/\r\n?|\n/).map((line) => line.trim())
    .filter((line) => !/^(?:(?:tirion|warning):|(?:session|workspace)\s*[:=]\s*\S+$)/i.test(line))
    // Start a leading whitespace scan only at the beginning of its run.
    .map((line) => line.replace(/(?:(?<!\s)\s+)?(?:[,(;·]\s*)?["']?\b(?:session|workspace)[ _-]*id["']?(?:\s*[:=]\s*|\s+)["']?[^\s,;)\]"']+["']?\)?/gi, '').trim())
    .filter(Boolean);
}

function shortError(error: unknown, stderr: string): string | undefined {
  const lines = reasonLines(stderr);
  const labeled = lines.filter((line) => /^error:/i.test(line)).map((line) => line.slice(6).trim()).filter(Boolean);
  const json = typeof error === 'string' ? oneLine(reasonLines(error).map((line) => line.replace(/^error:\s*/i, '')).join(' ')) : '';
  return json || labeled.at(-1) || lines.filter((line) => !/^error:\s*$/i.test(line)).at(-1);
}

export async function checkModelHealth(runner: Pick<CaptureRunner, 'capture'>, command: string, model: ModelSettings, outputDir?: string,
  options: CallOptions = {}): Promise<TirionRun> {
  const input = makeTempDir(join(tmpdir(), 'gs-health-'));
  try {
    const result = await callTirion(runner, command, 'health', model, 'low', input.path, outputDir ?? input.path, 'Reply with the word ok.', options);
    if (result.status !== 'completed' || result.reply.answer?.trim().toLowerCase() !== 'ok') {
      throw new ModelInterruption('provider', 'Provider health check did not reply with ok.');
    }
    return result;
  } finally { await input.cleanup(); }
}

// Windows limits a whole command line to 32,767 characters.
const maxPromptArgument = 20_000;

function promptArgument(prompt: string, folder: string): string {
  if (prompt.length > maxPromptArgument) {
    const path = join(folder, 'prompt.txt');
    writeFileSync(path, prompt, { mode: 0o600 });
    return `@${path}`;
  }
  // Tirion reads "@path" as a file and "@@" as a literal "@".
  return prompt.startsWith('@') ? `@${prompt}` : prompt;
}

export async function callTirion(runner: Pick<CaptureRunner, 'capture'>, command: string, role: TirionRole,
  model: ModelSettings, effort: Effort, cwd: string, outputDir: string, prompt: string, options: CallOptions = {}): Promise<TirionRun> {
  mkdirSync(outputDir, { recursive: true });
  const hooks = mkdtempSync(join(tmpdir(), 'gs-hooks-'));
  const hooksPath = join(hooks, 'hooks.json');
  const started = performance.now();
  let execution: Awaited<ReturnType<CaptureRunner['capture']>>;
  let cleanup: (() => void) | undefined;
  try {
    writeFileSync(hooksPath, JSON.stringify(permissionHooks()), { mode: 0o600 });
    cleanup = await options.references?.(cwd);
    const fullPrompt = [prompt, folderReminder, ...(options.previousStop ? [retryMessage(options.previousStop)] : [])].join('\n\n');
    const promptArg = promptArgument(fullPrompt, hooks);
    try {
      execution = await runner.capture({
        command, tirionRole: role,
        args: ['-p', promptArg, '--hooks-config', hooksPath, '--build-provider-profile', model.profile, '--build-base-model', model.model,
          '--reasoning-effort', effort, '--format', 'result-json', '--prompt-permission-mode', 'fail-on-ask',
          ...(role === 'writer' ? ['--access', 'workspace'] : ['--mode', 'ask', '--access', 'manual',
            '--deny-tool', 'shell', '--deny-tool', 'cargo_verify', '--deny-tool', 'cargo_refresh_facts']),
          '--timeout', String(tirionTimeout(role)), '--max-model-requests', role === 'health' ? '1' : role === 'writer' ? '20' : '12',
          '--no-subagents', '--ephemeral', '-C', cwd],
        cwd,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ModelInterruption('provider', safeModelError(`Could not start Tirion (${command}): ${message}`), { code: null, stdout: '', stderr: message }, role);
    }
  } finally {
    try { cleanup?.(); }
    finally { rmSync(hooks, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
  }
  const { code, signal, cutOff: workerCutOff } = execution;
  const stdout = redactSignInFile(execution.stdout);
  const stderr = redactSignInFile(execution.stderr);
  const elapsedMs = performance.now() - started;
  writeFileSync(join(outputDir, 'stdout.json'), stdout);
  writeFileSync(join(outputDir, 'stderr.log'), stderr);
  const details = { code, stdout: stdout.slice(-65536), stderr: stderr.slice(-65536) };
  const refusals = parseRefusals(stderr, safeModelError);
  let envelope: ResultEnvelope | null = null;
  const interrupted = (kind: 'provider' | 'timeout', reason: string, resetAt?: number | null) => {
    const exit = signal ?? (code && `exit ${String(code)}`);
    const diagnostic = stderr.split(/\r\n?|\n/).filter((line) => {
      const text = line.trim();
      return !text.startsWith('permission:') && !(text.startsWith('tool:') && text.includes('denied:'));
    }).join('\n');
    const message = shortError(envelope?.error, diagnostic) ?? `${reason}${exit ? ` (${exit})` : ''}`;
    return new ModelInterruption(kind, oneLine(safeModelError(message)), details, role, resetAt, model);
  };
  const cutOff = workerCutOff || signal !== null || [124, 130, 137, 143].includes(code ?? 0);
  const permissionStop = () => {
    const stop = refusals.stop;
    const refused = stop?.path ? stop : refusals.denied.findLast(({ tool }) => !stop || tool === stop.tool) ?? stop;
    return new ModelInterruption('permission', refused ? `Permission denied for ${refusalLabel(refused)}` : 'Permission denied (tool not reported)', details, role);
  };
  let result: TirionRun;
  try {
    if (code !== 0 && !cutOff && refusals.failOnAsk) throw permissionStop();
    envelope = parseEnvelope(stdout);
    if (envelope?.exit_classification === 'permission_fail' || envelope?.incomplete?.reason === 'fail_on_ask' ||
        envelope?.outcome?.reason === 'fail_on_ask') throw permissionStop();
    result = interpretResult(envelope, { code, elapsedMs, timeout: tirionTimeout(role) });
  } catch (error) {
    if (error instanceof ModelInterruption) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw interrupted(workerCutOff || (code !== 75 && cutOff) ? 'timeout' : 'provider', message);
  } finally {
    const continued = code === 0 && !cutOff && envelope?.outcome?.status === 'completed';
    for (const denied of refusals.denied) options.logPermission?.(role, refusalMessage(denied, continued));
  }
  if (code !== 75 && result.limit === '--max-model-requests') return result;
  if (workerCutOff) throw interrupted('timeout', result.diagnostic);
  if (code === 75 || result.usageLimit) throw interrupted('provider', [result.diagnostic, result.usageLimit?.reason].filter(Boolean).join(': '), result.usageLimit?.resetAt);
  if (result.status === 'cancelled' || result.limit === '--timeout' || cutOff) throw interrupted('timeout', result.diagnostic);
  if (code !== 0 || result.status !== 'completed' || !result.reply.answer?.trim()) {
    throw interrupted('provider', result.status === 'completed' && !result.reply.answer?.trim() ? 'Tirion returned an empty answer' : result.diagnostic);
  }
  return result;
}
