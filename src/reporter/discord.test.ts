import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDiscordTest } from './discord-test.js';
import { reportLine, sendDiscord } from './discord.js';
import type { Facts } from './facts.js';
import { makeSnapshot, type Attachment } from './snapshot.js';

vi.mock('./snapshot.js', () => ({ makeSnapshot: vi.fn() }));

const webhook = 'https://discord.com/api/webhooks/123/private-fixture';
const date = '2026-12-20';
const attachments = [
  { name: `graveyard-shift-${date}.png`, type: 'image/png', bytes: Buffer.from('png fixture') },
  { name: `graveyard-shift-${date}.pdf`, type: 'application/pdf', bytes: Buffer.from('pdf fixture') },
];

const reportFile = join(tmpdir(), 'crew', 'runs', `report-${date}.html`);
const message = (files: Attachment[]) => `Test: @everyone\n${reportLine(reportFile, files)}`;
const withPdf = 'Full report: open the attached PDF';
const withoutPdf = `Full report: report-${date}.html, on the computer that ran the crew`;

beforeEach(() => { vi.mocked(makeSnapshot).mockReset().mockResolvedValue({ attachments }); });
afterEach(() => { vi.useRealTimers(); });

function multipart(request: RequestInit | undefined) {
  const body = request?.body;
  if (!(body instanceof FormData)) throw new Error('Expected multipart body');
  return body;
}

function payload(form: FormData): unknown {
  const json = form.get('payload_json');
  if (typeof json !== 'string') throw new Error('Missing JSON payload');
  return JSON.parse(json) as unknown;
}

describe('Discord attachments', () => {
  it.each([
    { kind: 'a PDF', files: attachments, line: withPdf },
    { kind: 'only a picture', files: attachments.slice(0, 1), line: withoutPdf },
    { kind: 'no attachments', files: [], line: withoutPdf },
  ])('points to a report people can open with $kind', async ({ files, line }) => {
    vi.mocked(makeSnapshot).mockResolvedValue({ attachments: files });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    await expect(sendDiscord(webhook, message, reportFile, date, fetcher)).resolves.toBeNull();
    const request = fetcher.mock.calls[0]?.[1];
    const sent = files.length ? payload(multipart(request)) : JSON.parse(typeof request?.body === 'string' ? request.body : 'null') as unknown;
    // The exact content also proves that no folder path is sent.
    expect(sent).toMatchObject({ content: `Test: @everyone\n${line}` });
  });

  it.each([400, 413])('retries once with just the message after HTTP %i', async (status) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const note = vi.fn();
    await expect(sendDiscord(webhook, message, reportFile, date, fetcher, note)).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const form = multipart(fetcher.mock.calls[0]?.[1]);
    expect(payload(form)).toEqual({
      content: `Test: @everyone\n${withPdf}`, allowed_mentions: { parse: [] }, attachments: attachments.map(({ name }, id) => ({ id, filename: name })),
    });
    for (const [id, { name, type, bytes }] of attachments.entries()) {
      const file = form.get(`files[${String(id)}]`);
      expect(file).toMatchObject({ name, type });
      if (!(file instanceof Blob)) throw new Error('Missing attachment');
      expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
    }
    const request = fetcher.mock.calls[1]?.[1];
    expect(request?.body).toBe(JSON.stringify({ content: `Test: @everyone\n${withoutPdf}`, allowed_mentions: { parse: [] } }));
    expect(note.mock.calls).toEqual([[`Discord attachments incomplete: Discord rejected attachments (HTTP ${String(status)})`]]);
  });

  it('does not retry an unclear response', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    await expect(sendDiscord(webhook, message, reportFile, date, fetcher)).resolves.toBe('HTTP 503');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: 'attachment', files: attachments, timeout: 30_000 },
    { kind: 'text-only', files: [], timeout: 10_000 },
  ])('bounds $kind sends without retrying or exposing the webhook', async ({ files, timeout }) => {
    vi.useFakeTimers();
    vi.mocked(makeSnapshot).mockResolvedValue({ attachments: files });
    const fetcher = vi.fn<typeof fetch>((_url, request) => new Promise((_resolve, reject) => {
      request?.signal?.addEventListener('abort', () => { reject(new Error(webhook)); });
    }));
    const result = sendDiscord(webhook, message, reportFile, date, fetcher);
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('timed out');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('discord-test command', () => {
  let cwd: string;
  let newest: string;
  let older: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'gs-discord-cli-test-'));
    mkdirSync(join(cwd, 'runs'));
    newest = join(cwd, 'runs', `report-${date}.html`);
    older = join(cwd, 'runs', 'report-2026-12-19.html');
    writeFileSync(newest, '<h1>new</h1>');
    writeFileSync(older, '<h1>old</h1>');
    utimesSync(older, 100, 100);
  });
  afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

  it('sends a test message for the newest report or an explicit path without creating a journal', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    await expect(runDiscordTest([], cwd, webhook, fetcher)).resolves.toBe('Sent.');
    await expect(runDiscordTest([older], cwd, webhook, fetcher)).resolves.toBe('Sent.');
    expect(vi.mocked(makeSnapshot).mock.calls).toEqual([[newest, date], [older, '2026-12-19']]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const form = multipart(fetcher.mock.calls[0]?.[1]);
    expect(payload(form)).toMatchObject({ content: `Test: Graveyard Shift\n${withPdf}` });
    expect(readdirSync(cwd)).toEqual(['runs']);
  });

  describe('with a saved report', () => {
    const facts = JSON.parse(readFileSync(new URL('./test/good.json', import.meta.url), 'utf8')) as Facts;
    const summary = [
      'Test: Graveyard Shift — date-fns, 19:00–20:00 (1h 0m)',
      '24 mutants killed, 12 tests approved, 12 PRs opened',
      'Needs you: check 1 bug, review 11 PRs',
    ];
    const save = (file: string, shiftDate = facts.shift.date) => {
      writeFileSync(file, '<h1>saved</h1>');
      writeFileSync(file.replace(/\.html$/, '.json'), JSON.stringify({ ...facts, shift: { ...facts.shift, date: shiftDate } }));
    };

    it('sends the real counts and makes the snapshot with the date from the facts', async () => {
      save(newest);
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      await expect(runDiscordTest([], cwd, webhook, fetcher)).resolves.toBe('Sent.');
      expect(vi.mocked(makeSnapshot).mock.calls).toEqual([[newest, '2026-01-01']]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(payload(multipart(fetcher.mock.calls[0]?.[1]))).toMatchObject({ content: [...summary, withPdf].join('\n') });
    });

    it.each([
      { kind: 'in its name', name: `report-${date}.html`, expected: date },
      { kind: 'it was last changed', name: 'saved.html', expected: '2026-12-18' },
    ])('uses the date $kind when the date in the facts is not a plain date', async ({ name, expected }) => {
      const file = join(cwd, 'runs', name);
      save(file, '2026-01-01T19:00:00Z');
      const modified = new Date('2026-12-18T12:00:00Z');
      utimesSync(file, modified, modified);
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      await expect(runDiscordTest([file], cwd, webhook, fetcher)).resolves.toBe('Sent.');
      expect(vi.mocked(makeSnapshot).mock.calls).toEqual([[file, expected]]);
      expect(payload(multipart(fetcher.mock.calls[0]?.[1]))).toMatchObject({ content: [...summary, withPdf].join('\n') });
    });

    it('names the report file without its folder when no PDF is attached', async () => {
      save(newest);
      vi.mocked(makeSnapshot).mockResolvedValue({ attachments: attachments.slice(0, 1) });
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      await expect(runDiscordTest([], cwd, webhook, fetcher)).resolves.toBe('Sent.');
      // The exact content also proves that no folder path is sent.
      expect(payload(multipart(fetcher.mock.calls[0]?.[1]))).toMatchObject({ content: [...summary, withoutPdf].join('\n') });
    });
  });

  it('dry run saves both files without sending or creating a journal', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const folder = await runDiscordTest(['--dry-run'], cwd, undefined, fetcher);
    if (!folder) throw new Error('Missing dry-run folder');
    try {
      for (const { name, bytes } of attachments) expect(readFileSync(join(folder, name))).toEqual(bytes);
      expect(fetcher).not.toHaveBeenCalled();
      expect(readdirSync(cwd)).toEqual(['runs']);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
