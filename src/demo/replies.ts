import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelSettings } from '../config.js';
import type { CaptureRunner, Command } from '../scout/runner.js';
import { parseTirionResult, type TirionReply } from '../tirion.js';
import { sampleTests } from './paths.js';

export const replayBin = 'recorded-demo-reply';
export const missingRecordings = 'Demo recordings are missing; ask the maintainer to run npm run demo:record.';
const invalid = 'Demo reply recordings are invalid; run npm run demo:record again.';

type Role = 'writer' | 'reviewer';
type Reply = ModelSettings & TirionReply & { role: Role; at: string; patch?: string };
export type Replies = { version: 1; calls: Reply[] };
export type Mode = 'demo' | 'record';
export type DemoModels = { writer: ModelSettings; reviewer: ModelSettings };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roleName(value: unknown): value is Role {
  return value === 'writer' || value === 'reviewer';
}

function validReply(value: unknown): value is Reply {
  return object(value) && roleName(value.role) && typeof value.profile === 'string' && Boolean(value.profile.trim()) &&
    typeof value.model === 'string' && Boolean(value.model.trim()) && typeof value.at === 'string' && Number.isFinite(Date.parse(value.at)) &&
    typeof value.answer === 'string' && Boolean(value.answer.trim()) && (value.tokens === null || object(value.tokens)) &&
    (value.subscription_covered_usd_micros === null || typeof value.subscription_covered_usd_micros === 'number') &&
    (value.patch === undefined || (value.role === 'writer' && typeof value.patch === 'string'));
}

export function readRecording(file: string): string {
  try { return readFileSync(file, 'utf8'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error(missingRecordings, { cause: error });
    throw error;
  }
}

export function loadReplies(file: string): Replies {
  const text = readRecording(file);
  try {
    const data: unknown = JSON.parse(text);
    if (!object(data) || data.version !== 1 || !Array.isArray(data.calls) || !data.calls.every(validReply)) throw new Error(invalid);
    const replies: Replies = { version: 1, calls: data.calls };
    const models = recordedModels(replies);
    if (replies.calls.some(({ role, model, profile }) => model !== models[role].model || profile !== models[role].profile)) throw new Error(invalid);
    return replies;
  } catch { throw new Error(invalid); }
}

export function recordedModels({ calls }: Replies): DemoModels {
  const select = (role: Role): ModelSettings => {
    const call = calls.find((reply) => reply.role === role);
    if (!call) throw new Error(invalid);
    return { model: call.model, profile: call.profile };
  };
  const writer = select('writer');
  const reviewer = select('reviewer');
  if (writer.model.trim().toLowerCase() === reviewer.model.trim().toLowerCase()) throw new Error(invalid);
  return { writer, reviewer };
}

export function replyLabel({ model, at }: Pick<Reply, 'model' | 'at'>): string {
  return `recorded reply from ${model} on ${new Date(at).toISOString().slice(0, 10)}`;
}

export function replayCapture(mode: Mode, runner: CaptureRunner, replies: Replies, patchFile: string,
  label: (role: Role, text: string) => void, beforeReplay?: () => Promise<void>, start = 0) {
  if (mode !== 'demo') throw new Error('Recorded replies can only be replayed in demo mode.');
  let cursor = start;
  return {
    async capture(request: Command): ReturnType<CaptureRunner['capture']> {
      if (request.command !== replayBin || !roleName(request.tirionRole)) throw new Error('Recorded replies require a demo Writer or Reviewer call.');
      await beforeReplay?.();
      const item = replies.calls[cursor];
      if (item?.role !== request.tirionRole) throw new Error('Demo reply recording does not match this call; record the demo again.');
      if (item.patch) {
        writeFileSync(patchFile, item.patch);
        await runner.run({ command: 'git', args: ['apply', '--whitespace=nowarn', ...sampleTests.map((file) => `--include=${file}`), '--', patchFile], cwd: request.cwd });
      }
      cursor++;
      const provenance = replyLabel(item);
      label(item.role, provenance);
      return { code: 0, signal: null, stderr: `${provenance}\n`, stdout: JSON.stringify({ outcome: { status: 'completed' },
        final_text: item.answer, usage: { session: item.tokens }, subscription_covered_usd_micros: item.subscription_covered_usd_micros }) };
    },
    complete: () => cursor === replies.calls.length,
  };
}

export function recordCapture(runner: CaptureRunner, models: DemoModels, calls: Reply[], redact = (text: string) => text): CaptureRunner['capture'] {
  return async (request) => {
    const role = request.tirionRole;
    if (!roleName(role)) throw new Error('Only Writer and Reviewer replies can be recorded.');
    const at = new Date().toISOString();
    const response = await runner.capture(request);
    if (response.code === 0 && !response.signal && !response.cutOff) {
      const { reply, status, limit } = parseTirionResult(response.stdout);
      if (status === 'completed' && !limit && reply.answer?.trim()) {
        const patch = role === 'writer' ? await runner.run({ command: 'git', cwd: request.cwd, fullStdout: true,
          args: ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', ...sampleTests] }) : '';
        if (patch !== redact(patch)) throw new Error('A recorded test patch contains a local path; replace it with a portable path before recording again.');
        calls.push({ ...models[role], ...reply, answer: redact(reply.answer), role, at, ...(patch ? { patch } : {}) });
      }
    }
    return response;
  };
}

export const replyFile = (dir: string) => join(dir, 'replies.json');