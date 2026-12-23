import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { discordWebhookSetting, loadEnv, parseDiscordWebhook } from '../config.js';
import { isEntryPoint } from '../entry.js';
import { discordMessage, reportLine, sendDiscord } from './discord.js';
import type { Facts } from './facts.js';
import { makeSnapshot, type Attachment } from './snapshot.js';

async function newestReport(cwd: string) {
  const folder = join(cwd, 'runs');
  const reports = await Promise.all((await readdir(folder, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /^report-\d{4}-\d{2}-\d{2}(?:-.+)?\.html$/.test(entry.name))
    .map(async ({ name }) => {
      const file = join(folder, name);
      return { file, time: (await stat(file)).mtimeMs };
    }));
  return reports.sort((a, b) => b.time - a.time || b.file.localeCompare(a.file))[0]?.file;
}

async function testMessage(file: string, modified: Date) {
  const date = /\d{4}-\d{2}-\d{2}/.exec(basename(file))?.[0] ?? modified.toISOString().slice(0, 10);
  try {
    const facts = JSON.parse(await readFile(file.replace(/\.html$/i, '.json'), 'utf8')) as Facts;
    const content = discordMessage(facts.target, facts, file);
    return { content: (attachments: Attachment[]) => `Test: ${content(attachments)}`, date: /^\d{4}-\d{2}-\d{2}$/.test(facts.shift.date) ? facts.shift.date : date };
  } catch {
    return { content: (attachments: Attachment[]) => `Test: Graveyard Shift\n${reportLine(file, attachments)}`, date };
  }
}

export async function runDiscordTest(args: readonly string[], cwd: string, webhook: string | undefined, fetcher: typeof fetch) {
  let dryRun = false;
  let input: string | undefined;
  for (const arg of args) {
    if (arg === '--dry-run' && !dryRun) dryRun = true;
    else if (!arg.startsWith('-') && input === undefined) input = arg;
    else return;
  }
  if (!dryRun && webhook === undefined) return;
  const file = input === undefined ? await newestReport(cwd) : resolve(cwd, input);
  if (!file || !/\.html$/i.test(file)) return;
  const info = await stat(file);
  if (!info.isFile()) return;
  const { content, date } = await testMessage(file, info.mtime);
  if (!dryRun) return webhook && await sendDiscord(webhook, content, file, date, fetcher) === null ? 'Sent.' : undefined;

  const { attachments } = await makeSnapshot(file, date);
  if (attachments.length !== 2) return;
  const folder = await mkdtemp(join(tmpdir(), 'gs-discord-test-'));
  try {
    for (const { name, bytes } of attachments) await writeFile(join(folder, name), bytes);
    return folder;
  } catch {
    await rm(folder, { recursive: true, force: true });
    return;
  }
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  const cwd = process.cwd();
  let result: string | undefined;
  try {
    if (args.includes('--dry-run')) result = await runDiscordTest(args, cwd, undefined, fetch);
    else {
      loadEnv('.env', cwd);
      result = await runDiscordTest(args, cwd, parseDiscordWebhook(process.env[discordWebhookSetting]), fetch);
    }
  } catch { /* Only report the outcome, never configuration details or exceptions. */ }
  console.log(result ?? 'Not sent.');
  if (result === undefined) process.exitCode = 1;
}
