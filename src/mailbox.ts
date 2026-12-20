import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createAgentMailboxSession, FileAgentMailboxStore, omegaDurableTaskStepIdempotencyKey } from '@future-agi/omega-core';
import { crew, type CrewRole } from './crew.js';

export type Handoff = (from: CrewRole, to: CrewRole, source: string, destination: string, options?: { detailOnly?: boolean }) => Promise<string>;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const endpoint = (role: CrewRole) => ({ id: crew[role].id, kind: 'agent' } as const);

/** A mailbox transports immutable journal references; its acknowledgements are receipts, not completion. */
export function huntMailbox(stateDir: string, target: string, epochId: string, identity: string,
  log: (id: string, event: string) => void, onAcknowledged?: (from: CrewRole, to: CrewRole, source: string) => void,
  task: 'hunt' | 'ship' | 'night' = 'hunt'): Handoff {
  const taskId = `${task}:${target}`;
  const sessionKey = hash(omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId: identity }));
  // Omega atomically replaces the snapshot for each transition. Only Hunt's SQLite state
  // owner may mutate it, so Omega's expired file locks never admit overlapping Hunt writers.
  const store = new FileAgentMailboxStore(join(stateDir, 'mailbox', target, epochId, `${sessionKey}.json`));
  const sessionId = `${task}-${sessionKey}`;
  return async (from, to, source, destination, options) => {
    if (!await store.getSession(sessionId)) {
      await store.saveSession(createAgentMailboxSession({ id: sessionId, taskId,
        objective: `Pass journaled ${task} work between crew roles.`, policy: { requireAcknowledgement: true, allowedIntentKinds: ['handoff'] },
        participants: Object.values(crew).map(({ id, job, touches }) => ({ endpoint: endpoint(id),
          role: id === 'reviewer' ? 'reviewer' : 'worker', metadata: { job, touches } })),
      }));
    }
    const stepKey = omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId: destination });
    const id = `handoff-${hash(JSON.stringify([stepKey, from, to, source]))}`;
    const event = (status: string) => { log(id, `${from} -> ${to}: ${status}`); };
    // The caller holds Hunt's state-owner lock. Do not append an existing id: Omega's append
    // fingerprint also includes the sequence and timestamps minted on the original send.
    let delivery = await store.getDelivery(id);
    const replayed = delivery !== undefined;
    if (!delivery) {
      delivery = await store.appendDelivery({ id, sessionId, threadId: id, requiresAck: true,
        message: { id, taskId, from: endpoint(from), to: endpoint(to), intent: 'handoff', content: source, metadata: { destination } },
      });
      event('sent');
    }
    if (delivery.message.content !== source || delivery.message.metadata?.destination !== destination ||
        delivery.message.from.id !== from || delivery.message.to.id !== to) {
      throw new Error(`Unexpected handoff content for ${id}.`);
    }
    // Logging is not atomic with the snapshot. Report recovered phases explicitly in case
    // Hunt stopped after the store changed but before it could log the transition.
    if (replayed) event('sent (replayed)');
    if (delivery.status === 'acknowledged') {
      if (delivery.acknowledgement?.by.id !== to || delivery.acknowledgement.status !== 'received') {
        throw new Error(`Unexpected acknowledgement for ${id}.`);
      }
      event('claimed (replayed)');
      event('acknowledged (replayed)');
      return delivery.message.content;
    }
    const now = new Date().toISOString();
    if (delivery.status === 'queued' || (delivery.claimExpiresAt && delivery.claimExpiresAt <= now)) {
      const claimed = await store.claimNextDelivery({ sessionId, threadId: id, toId: to }, endpoint(to), { now });
      if (claimed?.id !== id) throw new Error(`Could not claim handoff ${id}.`);
      delivery = claimed;
      event('claimed');
    } else if (delivery.status === 'claimed') {
      event('claimed (replayed)');
    }
    if (delivery.status !== 'claimed' || delivery.claimedBy?.id !== to) throw new Error(`Unexpected handoff state for ${id}.`);
    await store.acknowledgeDelivery(id, { by: endpoint(to), status: 'received', summary: 'Journal reference received.' });
    event('acknowledged');
    if (!options?.detailOnly) onAcknowledged?.(from, to, source);
    return source;
  };
}
