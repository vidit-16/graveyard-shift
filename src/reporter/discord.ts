import { basename } from 'node:path';
import type { ScoutJournal } from '../journal.js';
import { nightStep } from '../night/index.js';
import { counted } from '../scout/log.js';
import type { Facts } from './facts.js';
import { bugsNeedingAttention, clockFor, reviewablePRs } from './render.js';
import { makeSnapshot, type Attachment } from './snapshot.js';

type Message = (attachments: Attachment[]) => string;

export function reportLine(reportFile: string, attachments: Attachment[]): string {
  return attachments.some(({ type }) => type === 'application/pdf')
    ? 'Full report: open the attached PDF'
    : `Full report: ${basename(reportFile)}, on the computer that ran the crew`;
}

export function discordMessage(target: string, facts: Facts, reportFile: string): Message {
  const { counts, shift, finished } = facts;
  const clock = clockFor(facts);
  const elapsed = Math.round((finished - shift.start) / 60_000);
  const bugs = bugsNeedingAttention(facts).length;
  const reviews = reviewablePRs(facts).length;
  const actions = [bugs ? `check ${counted(bugs, 'bug')}` : '', reviews ? `review ${counted(reviews, 'PR')}` : ''].filter(Boolean);
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\.git$/i.exec(facts.pushRemote ?? '')?.[1];
  const pulls = repo && counts.prs > 0 && facts.shipping.some(({ pr }) => pr.number !== null)
    ? `PRs: https://github.com/${repo}/pulls?${new URLSearchParams({ q: `is:pr is:open head:graveyard-shift/${shift.date}` }).toString()}` : null;
  const summary = [
    `Graveyard Shift — ${target}, ${clock.format(shift.start)}–${clock.format(finished)} (${String(Math.floor(elapsed / 60))}h ${String(elapsed % 60)}m)`,
    `${counted(counts.killed, 'mutant')} killed, ${counted(counts.approvedTests, 'test')} approved, ${counted(counts.prs, 'PR')} opened`,
    actions.length ? `Needs you: ${actions.join(', ')}` : 'Needs you: see report',
  ];
  return (attachments) => [...summary, reportLine(reportFile, attachments), ...(pulls ? [pulls] : [])].join('\n');
}

async function post(webhook: string, content: string, attachments: Attachment[], fetcher: typeof fetch): Promise<number | string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, attachments.length ? 30_000 : 10_000);
  try {
    const payload = { content, allowed_mentions: { parse: [] } };
    const form = new FormData();
    if (attachments.length) {
      form.set('payload_json', JSON.stringify({ ...payload, attachments: attachments.map(({ name }, id) => ({ id, filename: name })) }));
      attachments.forEach(({ name, type, bytes }, id) => {
        form.set(`files[${String(id)}]`, new Blob([new Uint8Array(bytes)], { type }), name);
      });
    }
    const response = await fetcher(`${webhook}?wait=true`, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      ...(attachments.length ? { body: form } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
    });
    // We need only the status. Never read a response body or log a fetch exception.
    void response.body?.cancel().catch(() => {});
    return controller.signal.aborted ? 'timed out' : response.ok ? null : response.status;
  } catch {
    return controller.signal.aborted ? 'timed out' : 'request failed';
  } finally {
    clearTimeout(timer);
  }
}

export async function sendDiscord(webhook: string, content: Message, reportFile: string, date: string, fetcher: typeof fetch,
  note: (message: string) => void = () => {}): Promise<string | null> {
  const snapshot = await makeSnapshot(reportFile, date).catch(() => ({ attachments: [], warning: 'browser failed' }));
  let warning = snapshot.warning;
  let failure = await post(webhook, content(snapshot.attachments), snapshot.attachments, fetcher);
  if (snapshot.attachments.length && (failure === 400 || failure === 413)) {
    warning = `Discord rejected attachments (HTTP ${String(failure)})`;
    failure = await post(webhook, content([]), [], fetcher);
  }
  if (warning) note(`Discord attachments incomplete: ${warning}`);
  return typeof failure === 'number' ? `HTTP ${String(failure)}` : failure;
}

export async function notifyDiscord(journal: ScoutJournal, webhook: string, content: () => Message, reportFile: string, date: string,
  logFailure: (message: string) => void, fetcher: typeof fetch): Promise<void> {
  const note = (message: string) => {
    try { logFailure(message); }
    catch { /* An optional diagnostic must not fail the report if the log is unavailable. */ }
  };
  let failure: string | null;
  try {
    if (await journal.completedResult('discord-send-claimed') !== undefined) return;
    // Claim before sending: a crash or ambiguous timeout cannot safely be retried.
    await nightStep(journal, 'discord-send-claimed', () => true);
    failure = await sendDiscord(webhook, content(), reportFile, date, fetcher, note);
  } catch {
    failure = 'could not prepare notification';
  }
  if (failure === null) {
    try { await nightStep(journal, 'discord-sent', () => true); }
    catch { /* The durable claim still prevents a second send. */ }
  } else note(`Discord message not sent: ${failure}`);
}
