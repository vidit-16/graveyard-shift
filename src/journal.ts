import {
  omegaDurableTaskStepIdempotencyKey,
  runOmegaDurableTaskEpoch,
  SqliteOmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition,
  type OmegaDurableTaskStepHandler,
} from '@future-agi/omega-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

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
export async function openScoutJournal(stateDir: string, taskId: string, epochId: string): Promise<ScoutJournal> {
  mkdirSync(stateDir, { recursive: true });
  const journal = await SqliteOmegaDurableTaskJournalStore.open(join(stateDir, 'journal.sqlite'));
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
      return runOmegaDurableTaskEpoch({ taskId, epochId, steps: definitions, journal, takeOverStepIds });
    },
    async completedResult(stepId) {
      const base = omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId });
      const { key } = await currentAttempt(journal, base);
      const record = await journal.get(key);
      return record?.status === 'succeeded' ? record.result : undefined;
    },
    async completedSteps() {
      return (await journal.list({ taskId, epochId, status: 'succeeded' })).map(({ stepId }) => stepId);
    },
    failedSteps: () => journal.list({ taskId, epochId, status: 'failed' }),
    close: () => { journal.close(); },
  };
}
