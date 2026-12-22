import {
  omegaDurableTaskStepIdempotencyKey,
  runOmegaDurableTaskEpoch,
  SqliteOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition,
  type OmegaDurableTaskStepHandler,
} from '@future-agi/omega-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export function activity(stepId: string, handler: OmegaDurableTaskStepHandler): OmegaDurableTaskStepDefinition {
  return { stepId, stepKind: 'activity', handler };
}

export async function journalRecords(stateDir: string, taskId: string, epochId?: string) {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(join(stateDir, 'journal.sqlite'));
  try { return await journal.list({ taskId, ...(epochId === undefined ? {} : { epochId }) }); }
  finally { journal.close(); }
}

export interface ScoutJournal {
  run(steps: readonly OmegaDurableTaskStepDefinition[]): ReturnType<typeof runOmegaDurableTaskEpoch>;
  completedResult(stepId: string): Promise<unknown>;
  hasStep(stepId: string): Promise<boolean>;
  completedSteps(): Promise<string[]>;
  failedSteps(): Promise<readonly { stepId: string; error?: string; updatedAt: string }[]>;
  close(): void;
}

async function currentAttempt(journal: SqliteOmegaDurableTaskJournalStore, base: string) {
  // Omega does not transition a failed record back to started. Keep failed attempts for diagnostics.
  for (let retry = 0; ; retry++) {
    const key = retry ? `${base}:retry:${String(retry)}` : base;
    const record = await journal.get(key);
    if (!record || record.status === 'succeeded' || record.status === 'started') {
      return { key, started: record?.status === 'started' };
    }
  }
}

/** The caller must hold the Scout state lock before taking over any orphaned activity claims. */
export async function openScoutJournal(stateDir: string, taskId: string, epochId: string,
  onBusy?: (stepId: string) => void): Promise<ScoutJournal> {
  mkdirSync(stateDir, { recursive: true });
  const journal = await SqliteOmegaDurableTaskJournalStore.open(join(stateDir, 'journal.sqlite'));
  const store: OmegaDurableTaskJournalStore = onBusy ? {
    get: (key) => journal.get(key),
    list: (filter) => journal.list(filter),
    async save(record) {
      try { return await journal.save(record); }
      catch (error) {
        if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error;
        // Retry the journal write, not the worker action that produced this record.
        onBusy(record.stepId);
        await setTimeout(250);
        try { return await journal.save(record); }
        catch (retryError) {
          if (!(retryError instanceof Error && 'errcode' in retryError && retryError.errcode === 5)) throw retryError;
          throw new Error(`State journal is still busy while saving ${record.stepId}.`, { cause: retryError });
        }
      }
    },
  } : journal;
  return {
    async run(steps) {
      const takeOverStepIds: string[] = [];
      const definitions: OmegaDurableTaskStepDefinition[] = [];
      for (const step of steps) {
        const base = omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId: step.stepId });
        const attempt = await currentAttempt(journal, base);
        if (attempt.started) takeOverStepIds.push(step.stepId);
        definitions.push({ ...step, idempotencyKey: attempt.key });
      }
      return runOmegaDurableTaskEpoch({ taskId, epochId, steps: definitions, journal: store, takeOverStepIds });
    },
    async completedResult(stepId) {
      const base = omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId });
      const { key } = await currentAttempt(journal, base);
      const record = await journal.get(key);
      return record?.status === 'succeeded' ? record.result : undefined;
    },
    async hasStep(stepId) {
      return Boolean(await journal.get(omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId })));
    },
    async completedSteps() {
      return (await journal.list({ taskId, epochId, status: 'succeeded' })).map(({ stepId }) => stepId);
    },
    failedSteps: () => journal.list({ taskId, epochId, status: 'failed' }),
    close: () => { journal.close(); },
  };
}
