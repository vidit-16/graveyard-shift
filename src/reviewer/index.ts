import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { HuntSettings } from '../config.js';
import type { ReviewWork } from '../night/attention.js';
import type { Git } from '../scout/git.js';
import type { CaptureRunner } from '../scout/runner.js';
import type { Survivor } from '../scout/survivors.js';
import { makeTempDir } from '../temp-dir.js';
import { callTirion, folderReminder, retryPermission, type TirionReply } from '../tirion.js';
import { renderPrompt } from '../writer/index.js';

export type Decision = { decision: 'approve' | 'reject'; reason: string };
export type ReviewCall = { reply: TirionReply | null; error: string | null; model?: string };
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

export function snapshot(root: string, omit?: string): string {
  const hash = createHash('sha256');
  function walk(dir: string) {
    for (const name of readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const file = join(dir, name);
      if (file === omit) continue;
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

export async function copyTrackedFiles(git: Git, worktree: string, copy: string): Promise<void> {
  const tree = await git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], worktree, true);
  const root = resolve(worktree);
  const directories = new Map([[root, true]]);
  function isDirectory(path: string): boolean {
    const known = directories.get(path);
    if (known !== undefined) return known;
    const exists = isDirectory(dirname(path)) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
    directories.set(path, exists);
    return exists;
  }
  for (const entry of tree.split('\0')) {
    // Only regular blobs: Git may materialize a tracked symlink as a plain file on Windows.
    if (!/^100(?:644|755) blob [0-9a-f]+\t/.test(entry)) continue;
    const parts = entry.slice(entry.indexOf('\t') + 1).split('/');
    if (parts.some((part) => {
      const name = part.toLowerCase();
      return !name || ['.', '..', '.git', '.tirion', 'node_modules'].includes(name) || name.startsWith('.env') ||
        (process.platform === 'win32' && (/[\\:]/.test(part) || /[. ]$/.test(part)));
    })) continue;
    const source = join(root, ...parts);
    // Never follow a link or junction that replaced a directory or file in the live checkout.
    if (!isDirectory(dirname(source)) || !lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
    const destination = join(copy, ...parts);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
}

export async function reviewCall(runner: Pick<CaptureRunner, 'capture'>, git: Git, settings: HuntSettings, worktree: string,
  packagePath: string, outputDir: string, prompt: string, bug: boolean, writerModel?: string, readyAt?: number, review?: ReviewWork,
  onPermissionRetry?: () => void): Promise<ReviewCall & { decision: Decision | null }> {
  // A throwaway checkout avoids resetting installed dependencies, configuration, or someone’s files.
  const prefix = join(tmpdir(), 'gs-review-');
  let copy = makeTempDir(prefix);
  const cwd = () => join(copy.path, packagePath);
  const prepare = async () => {
    await copyTrackedFiles(git, worktree, copy.path);
    mkdirSync(cwd(), { recursive: true });
    return snapshot(copy.path);
  };
  try {
    let before = await prepare();
    const call = (model: HuntSettings['reviewer'], retry?: boolean) => {
      if (retry) onPermissionRetry?.();
      return callTirion(runner, settings.tirionBin, 'reviewer', model,
        bug ? settings.bugEffort : settings.effort, cwd(), outputDir, retry ? `${prompt}\n\nReminder: ${folderReminder}` : prompt);
    };
    const reset = async () => {
      const previous = copy;
      copy = makeTempDir(prefix);
      await previous.cleanup();
      before = await prepare();
    };
    const result = await (settings.plan ? settings.plan('reviewer', settings.reviewer, call, writerModel, reset,
      { id: outputDir, ...(readyAt === undefined ? {} : { readyAt }), ...(review ? { review } : {}) }) : retryPermission((retry) => call(settings.reviewer, retry), reset));
    const { reply, status, limit, diagnostic } = result;
    const actual = result.model === undefined ? {} : { model: result.model };
    if (limit) return { ...actual, decision: null, reply, error: `Reviewer reached ${limit}: ${diagnostic}` };
    if (status !== 'completed') throw new Error(`Reviewer did not complete: ${diagnostic}`);
    if (snapshot(copy.path) !== before) {
      return { ...actual, decision: null, reply, error: 'Reviewer changed files; discarded the review checkout.' };
    }
    try {
      return { ...actual, decision: parseDecision(reply.answer), reply, error: null };
    } catch (error) {
      return { ...actual, decision: null, reply, error: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    await copy.cleanup();
  }
}
