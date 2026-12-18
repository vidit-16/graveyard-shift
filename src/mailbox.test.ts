import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileAgentMailboxStore } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { huntMailbox } from './mailbox.js';

const target = 'date-fns';
const sha = 'a'.repeat(40);
const identity = 'src/add/index.ts:1:hash';
const from = `write:1:${identity}`;
const to = `attempt:1:${identity}`;

describe('crew mailbox recovery', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gs-mailbox-')); });
  afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

  function mailboxPath(): string {
    const root = join(dir, 'mailbox', target, sha);
    return join(root, readdirSync(root).find((name) => name.endsWith('.json')) ?? 'missing');
  }

  const store = () => new FileAgentMailboxStore(mailboxPath());

  it.each(['sent', 'claimed', 'acknowledged'])('reopens after a stop just after %s, without resending', async (state) => {
    const first = huntMailbox(dir, target, sha, identity, (_id, event) => {
      if (event.endsWith(`: ${state}`)) throw new Error('interrupted');
    });
    await expect(first('writer', 'verifier', from, to)).rejects.toThrow('interrupted');
    const [original] = await store().listDeliveries();
    expect(original?.status).toBe(state === 'sent' ? 'queued' : state);
    const log = vi.fn<(id: string, event: string) => void>();
    const reopened = huntMailbox(dir, target, sha, identity, log);
    await expect(reopened('writer', 'verifier', from, to)).resolves.toBe(from);
    const [delivery, ...rest] = await store().listDeliveries();
    expect(rest).toEqual([]);
    expect(delivery).toMatchObject({ status: 'acknowledged', attempts: 1, claimedBy: { id: 'verifier' },
      acknowledgement: { status: 'received', by: { id: 'verifier' } } });
    expect(delivery?.id).toBe(original?.id);
    expect(log.mock.calls.map(([, event]) => event)).not.toContain('writer -> verifier: sent');
  });

  it('recovers an orphaned store lock and ignores a partial snapshot left before its rename', async () => {
    const stopped = huntMailbox(dir, target, sha, identity, (_id, event) => {
      if (event.endsWith(': sent')) throw new Error('interrupted');
    });
    await expect(stopped('writer', 'verifier', from, to)).rejects.toThrow('interrupted');
    const [original] = await store().listDeliveries();
    const filePath = mailboxPath();
    mkdirSync(`${filePath}.lock`);
    writeFileSync(join(`${filePath}.lock`, 'owner.json'), JSON.stringify({
      pid: process.pid, token: 'orphan', createdAt: new Date(Date.now() - 60_000).toISOString(),
    }));
    writeFileSync(`${filePath}.${String(process.pid)}.partial.tmp`, '{"sessions":');
    await expect(huntMailbox(dir, target, sha, identity, () => {})('writer', 'verifier', from, to)).resolves.toBe(from);
    const deliveries = await store().listDeliveries();
    expect(deliveries).toMatchObject([{ id: original?.id, status: 'acknowledged', attempts: 1 }]);
    expect(deliveries).toHaveLength(1);
  });

  it('reclaims just the expired delivery and leaves unrelated queued work alone', async () => {
    const stopped = huntMailbox(dir, target, sha, identity, (_id, event) => {
      if (event.endsWith(': claimed')) throw new Error('interrupted');
    });
    await expect(stopped('writer', 'verifier', from, to)).rejects.toThrow('interrupted');
    const [original] = await store().listDeliveries();
    vi.setSystemTime(Date.parse(original?.claimExpiresAt ?? '') + 1);
    const reopened = huntMailbox(dir, target, sha, identity, () => {});
    await expect(reopened('writer', 'verifier', from, `${to}:new`)).resolves.toBe(from);
    expect((await store().listDeliveries())[0]?.status).toBe('claimed');
    await expect(reopened('writer', 'verifier', from, to)).resolves.toBe(from);
    expect((await store().listDeliveries())[0]).toMatchObject({ id: original?.id, status: 'acknowledged', attempts: 2 });
  });
});
