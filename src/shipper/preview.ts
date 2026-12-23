import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { openScoutJournal } from '../journal.js';
import { huntMailbox } from '../mailbox.js';
import { createNightLog } from '../scout/log.js';
import { shipSteps } from './index.js';
import { leftOutNote, shipInputs } from './prepare.js';
import type { LocalSettings } from './settings.js';

/** Preview each exact verified proposal without publishing or combining patches. */
export async function previewShip(project: string, { stateDir, target }: LocalSettings, date: string) {
  const { sha, files, leftOut } = shipInputs(stateDir, target, 'preview', new Set());
  const journal = await openScoutJournal(stateDir, `preview:${target}`, date);
  const log = createNightLog(project, date, target);
  const handoff = huntMailbox(stateDir, target, date, 'preview', () => {}, (from, to) => { log.write(`${from} → ${to}`, 'local preview'); }, 'ship');
  try {
    const step = shipSteps(journal);
    const messages = await step('preview', async () => {
      const patches = join(stateDir, 'pr-previews');
      mkdirSync(patches, { recursive: true });
      const messages: string[] = [];
      for (const { file, title, proposals } of files) {
        for (const [index, proposal] of proposals.entries()) {
          await handoff('reviewer', 'shipper', proposal.source ?? sha, 'preview');
          const suffix = proposals.length === 1 ? '' : `-${String(index + 1)}`;
          const path = join(patches, `${file.split('/').slice(1).join('-')}${suffix}.patch`);
          writeFileSync(path, proposal.patch);
          messages.push(`PR preview (not opened): ${title}; patch saved at ${relative(stateDir, path).replaceAll('\\', '/')}`);
        }
      }
      return messages;
    });
    for (const file of leftOut) log.write('shipper', leftOutNote(file));
    for (const text of messages.length ? messages : ['No approved patch to preview; no PR was opened.']) log.write('shipper', text);
    return messages;
  } finally { journal.close(); }
}
