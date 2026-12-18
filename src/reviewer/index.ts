import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { callTirion, type TirionReply } from '../tirion.js';
import { renderPrompt } from '../writer/index.js';

export type Decision = { decision: 'approve' | 'reject'; reason: string };
export type ReviewCall = { reply: TirionReply | null; error: string | null };
export type Review = (Decision | { decision: 'unreviewed'; reason: string }) & {
  model: string;
  promptHash: string;
  calls: ReviewCall[];
};

export function reviewerPrompt(template: string, project: string, survivor: Survivor, proposal: string, evidence: string): string {
  return renderPrompt(template, {
    project, file: survivor.file, 'line range': survivor.line === survivor.endLine ? `line ${String(survivor.line)}`
      : `lines ${String(survivor.line)}–${String(survivor.endLine)}`,
    'original line': survivor.originalLine, 'mutated line': survivor.mutatedLine, proposal, evidence,
  });
}

export function parseDecision(answer: string | null): Decision {
  const line = answer?.trimEnd().split('\n').at(-1) ?? '';
  let value: { decision?: unknown; reason?: unknown } | null;
  try { value = JSON.parse(line) as typeof value; } catch { throw new Error('Reviewer did not end with valid decision JSON.'); }
  if ((value?.decision !== 'approve' && value?.decision !== 'reject') || typeof value.reason !== 'string' || !value.reason.trim()) {
    throw new Error('Reviewer decision must be approve or reject with a nonempty reason.');
  }
  return { decision: value.decision, reason: value.reason };
}

function snapshot(root: string): string {
  const hash = createHash('sha256');
  function walk(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name);
      const stat = lstatSync(file);
      const content = stat.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex')
        : stat.isSymbolicLink() ? readlinkSync(file) : null;
      hash.update(JSON.stringify([file, stat.mode, content]));
      if (stat.isDirectory()) walk(file);
    }
  }
  walk(root);
  return hash.digest('hex');
}

export async function reviewCall(runner: Pick<CaptureRunner, 'capture'>, settings: HuntSettings, worktree: string,
  packagePath: string, outputDir: string, prompt: string, bug: boolean): Promise<ReviewCall & { decision: Decision | null }> {
  // A throwaway checkout avoids resetting installed dependencies, configuration, or someone’s files.
  // Do not copy symlinks pointing out of the snapshot or expose Git metadata and installed dependencies.
  const copy = mkdtempSync(join(tmpdir(), 'gs-review-'));
  try {
    cpSync(worktree, copy, { recursive: true, filter: (source) => !['.git', '.tirion', 'node_modules'].includes(basename(source)) &&
      !basename(source).startsWith('.env') && !lstatSync(source).isSymbolicLink() });
    const before = snapshot(copy);
    const result = await callTirion(runner, settings.tirionBin, 'reviewer', settings.reviewer,
      bug ? settings.bugEffort : settings.effort, join(copy, packagePath), outputDir, prompt);
    const { reply, status, limit, diagnostic } = result;
    if (limit) return { decision: null, reply, error: `Reviewer reached ${limit}: ${diagnostic}` };
    if (status !== 'completed') throw new Error(`Reviewer did not complete: ${diagnostic}`);
    if (snapshot(copy) !== before) {
      return { decision: null, reply, error: 'Reviewer changed files; discarded the review checkout.' };
    }
    try {
      return { decision: parseDecision(reply.answer), reply, error: null };
    } catch (error) {
      return { decision: null, reply, error: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
