import { posix } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { callTirion, retryPermission, parseTirionResult, type CallOptions, type TirionReply, type TirionRun } from '../tirion.js';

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
  const prompt = renderPrompt(template, values);
  return retry ? `${prompt}\n\nThe previous attempt failed the ${retry.failedCheck} check.\nEvidence:\n${retry.evidence}` : prompt;
}

export function renderPrompt(template: string, values: Record<string, string>): string {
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
  return parts.join('');
}

export type WriterResult = TirionReply;
export type WriterRun = Omit<TirionRun, 'reply'> & { writer: WriterResult };

function asWriter({ reply, ...run }: TirionRun): WriterRun {
  return { ...run, writer: reply };
}

export function parseWriterResult(stdout: string, execution?: { code: number | null; elapsedMs: number }): WriterRun {
  return asWriter(parseTirionResult(stdout, execution));
}

export async function writeTest(runner: Pick<CaptureRunner, 'capture'>, settings: HuntSettings, packageDir: string | (() => string),
  attemptDir: string, prompt: string, reset?: () => Promise<void>, options: CallOptions = {}): Promise<WriterRun> {
  const call = (model: HuntSettings['writer'], retry?: string) => {
    if (retry && !options.previousStop) options.logPermission?.('writer', `retrying once after a permission stop: ${retry}`);
    return callTirion(runner, settings.tirionBin, 'writer', model, settings.effort,
      typeof packageDir === 'function' ? packageDir() : packageDir, attemptDir, prompt, { ...options, previousStop: retry });
  };
  const context = { id: attemptDir, ...(options.previousStop ? { previousStop: options.previousStop } : {}) };
  return asWriter(await (settings.plan ? settings.plan('writer', settings.writer, call, undefined, reset, context)
    : retryPermission((retry) => call(settings.writer, retry), reset, options.previousStop)));
}
