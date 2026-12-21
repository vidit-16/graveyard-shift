import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openScoutJournal } from '../journal.js';
import { huntMailbox } from '../mailbox.js';
import { createNightLog } from '../scout/log.js';
import { shipSteps } from './index.js';
import { shipInputs } from './prepare.js';
import type { LocalSettings } from './settings.js';

/** A demo has at most one approved proposal. Preview the exact verified patch without publishing or combining it. */
export async function previewShip(project: string, { stateDir, target }: LocalSettings, date: string) {
  const { sha, files } = shipInputs(stateDir, target, 'preview', new Set());
  const journal = await openScoutJournal(stateDir, `preview:${target}`, date);
  const log = createNightLog(project, date, target);
  const handoff = huntMailbox(stateDir, target, date, 'preview', () => {}, (from, to) => { log.write(`${from} → ${to}`, 'local preview'); }, 'ship');
  try {
    const step = shipSteps(journal);
    const messages = await step('preview', async () => {
      const patches = join(stateDir, 'pr-previews');
      mkdirSync(patches, { recursive: true });
      if (!files.length) return ['No approved patch to preview; no PR was opened.'];
      const messages: string[] = [];
      for (const { file, title, proposals } of files) {
        const [proposal] = proposals;
        if (!proposal || proposals.length !== 1) throw new Error('A demo preview requires one verified patch per file.');
        await handoff('reviewer', 'shipper', proposal.source ?? sha, 'preview');
        const path = join(patches, `${file.split('/').slice(1).join('-')}.patch`);
        writeFileSync(path, proposal.patch);
        messages.push(`would open a PR: ${title}; patch saved at ${path}`);
      }
      return messages;
    });
    for (const text of messages) log.write('shipper', text);
    return messages;
  } finally { journal.close(); }
}
