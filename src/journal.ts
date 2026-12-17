import {
  omegaDurableTaskStepIdempotencyKey,
  runOmegaDurableTaskEpoch,
  SqliteOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskStepDefinition,
  type OmegaDurableTaskStepHandler,
} from '@future-agi/omega-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function activity(stepId: string, handler: OmegaDurableTaskStepHandler): OmegaDurableTaskStepDefinition {
  return { stepId, stepKind: 'activity', handler };
}

export interface ScoutJournal {
  run(steps: readonly OmegaDurableTaskStepDefinition[]): ReturnType<typeof runOmegaDurableTaskEpoch>;
  close(): void;
}

function attemptKey(taskId: string, epochId: string, stepId: string, attempts: OmegaDurableTaskJournalRecord[]): string {
  const current = attempts.find(({ status }) => status === 'succeeded' || status === 'started');
  if (current) return current.idempotencyKey;
  // Omega does not transition a failed record back to started. Keep failed attempts for diagnostics.
  const base = omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId });
  return attempts.length ? `${base}:retry:${String(attempts.length)}` : base;
}

/** The caller must hold the Scout state lock before taking over any orphaned activity claims. */
export async function openScoutJournal(stateDir: string, taskId: string, epochId: string): Promise<ScoutJournal> {
  mkdirSync(stateDir, { recursive: true });
  const journal = await SqliteOmegaDurableTaskJournalStore.open(join(stateDir, 'journal.sqlite'));
  return {
    async run(steps) {
      const byStep = new Map<string, OmegaDurableTaskJournalRecord[]>();
      for (const record of await journal.list({ taskId, epochId })) {
        const attempts = byStep.get(record.stepId) ?? [];
        attempts.push(record);
        byStep.set(record.stepId, attempts);
      }
      const takeOverStepIds: string[] = [];
      const definitions = steps.map((step) => {
        const attempts = byStep.get(step.stepId) ?? [];
        if (attempts.some(({ status }) => status === 'started')) takeOverStepIds.push(step.stepId);
        return { ...step, idempotencyKey: attemptKey(taskId, epochId, step.stepId, attempts) };
      });
      return runOmegaDurableTaskEpoch({ taskId, epochId, steps: definitions, journal, takeOverStepIds });
    },
    close: () => { journal.close(); },
  };
}
