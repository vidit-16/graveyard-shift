import { basename } from 'node:path';
import type { ScoutJournal } from '../journal.js';
import { nightStep } from '../night/index.js';
import { counted } from '../scout/log.js';
import type { Facts } from './facts.js';
import { bugsNeedingAttention, clockFor, reviewablePRs } from './render.js';

export function discordMessage(target: string, facts: Facts, reportFile: string): string {
  const { counts, shift, finished } = facts;
  const clock = clockFor(facts);
  const elapsed = Math.round((finished - shift.start) / 60_000);
  const bugs = bugsNeedingAttention(facts).length;
  const reviews = reviewablePRs(facts).length;
  const actions = [bugs ? `check ${counted(bugs, 'bug')}` : '', reviews ? `review ${counted(reviews, 'PR')}` : ''].filter(Boolean);
  return [
    `Graveyard Shift — ${target}, ${clock.format(shift.start)}–${clock.format(finished)} (${String(Math.floor(elapsed / 60))}h ${String(elapsed % 60)}m)`,
    `${counted(counts.killed, 'mutant')} killed, ${counted(counts.approvedTests, 'test')} approved, ${counted(counts.prs, 'PR')} opened`,
    actions.length ? `Needs you: ${actions.join(', ')}` : 'Needs you: see report',
    `Report: ${basename(reportFile)}`,
  ].join('\n');
}

async function post(webhook: string, content: string, fetcher: typeof fetch): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, 10_000);
  try {
    const response = await fetcher(`${webhook}?wait=true`, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    });
    // We need only the status. Never read a response body or log a fetch exception.
    void response.body?.cancel().catch(() => {});
    return response.ok ? null : `HTTP ${String(response.status)}`;
  } catch {
    return controller.signal.aborted ? 'timed out' : 'request failed';
  } finally {
    clearTimeout(timer);
  }
}

export async function notifyDiscord(journal: ScoutJournal, webhook: string | undefined, content: () => string,
  logFailure: (message: string) => void, fetcher: typeof fetch): Promise<void> {
  if (webhook === undefined) return;
  let failure: string | null;
  try {
    if (await journal.completedResult('discord-send-claimed') !== undefined) return;
    // Claim before sending: a crash or ambiguous timeout cannot safely be retried.
    await nightStep(journal, 'discord-send-claimed', () => true);
    failure = await post(webhook, content(), fetcher);
  } catch {
    failure = 'could not prepare notification';
  }
  if (failure === null) {
    try { await nightStep(journal, 'discord-sent', () => true); }
    catch { /* The durable claim still prevents a second send. */ }
  } else {
    try { logFailure(`Discord message not sent: ${failure}`); }
    catch { /* An optional diagnostic must not fail the report if the log is unavailable. */ }
  }
}
