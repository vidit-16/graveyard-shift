import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { collectEvidence } from '../reporter/facts.js';
import { createNightLog } from '../scout/log.js';
import { openScoutJournal } from '../journal.js';
import { parseNightSettings } from './settings.js';
import { prepareNightFacts } from './time.js';

it('requires the trusted PATH Tirion and refuses rehearsal targets for GitHub delivery', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gs-night-settings-'));
  try {
    const repo = 'https://github.com/alice/example.git';
    const env = { GS_TARGET: 'demo', GS_SHIP: 'github', GS_SHIP_REPO: 'alice/example', GS_SONAR_PROJECT: 'demo', GS_GITHUB_TOKEN: 'fixture-token',
      GS_WRITER_PROFILE: 'test', GS_WRITER_MODEL: 'writer', GS_REVIEWER_PROFILE: 'test', GS_REVIEWER_MODEL: 'reviewer' };
    mkdirSync(join(cwd, 'targets'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo, packageDir: '.', install: 'setup', addStryker: 'setup', testCommand: 'vitest run' }));
    const file = process.platform === 'win32' ? 'tirion.exe' : 'tirion';
    const trusted = join(cwd, file);
    const impostor = join(cwd, 'stand-in', file);
    mkdirSync(join(cwd, 'stand-in'));
    writeFileSync(trusted, '', { mode: 0o755 });
    writeFileSync(impostor, '', { mode: 0o755 });
    vi.stubEnv('PATH', cwd);
    expect(parseNightSettings({ ...env, GS_TIRION_BIN: trusted }, cwd)).toMatchObject({ rehearsal: false, hunt: { tirionBin: trusted } });
    expect(() => parseNightSettings({ ...env, GS_TIRION_BIN: impostor }, cwd)).toThrow('requires the real Tirion');
    expect(() => parseNightSettings({ ...env, GS_TARGET: 'rehearsal' }, cwd)).toThrow('Rehearsal targets cannot ship');
    expect(parseNightSettings({ ...env, GS_SHIP: 'local', GS_TIRION_BIN: impostor }, cwd).rehearsal).toBe(true);
  } finally { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); }
});

it('labels the rehearsal log and passes the label to the existing report evidence', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gs-rehearsal-facts-'));
  const shift = { date: '2026-07-11', rehearsal: true, start: Date.now(), deadline: Date.now() + 60_000, roundSize: 1, max: null };
  const journal = await openScoutJournal(cwd, 'night-phase:demo', shift.date);
  try {
    await prepareNightFacts(cwd, 'demo', journal, shift);
    const log = createNightLog(cwd, shift.date, 'demo');
    expect(readFileSync(log.file, 'utf8').split('\n')[0]).toContain('Rehearsal');
    const evidence = await collectEvidence(cwd, 'demo', shift);
    expect(evidence.incidents).toContainEqual(expect.objectContaining({ text: 'Rehearsal — not an official run.' }));
  } finally { journal.close(); rmSync(cwd, { recursive: true, force: true }); }
});
