import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadHuntSettings, type HuntSettings } from '../config.js';
import { loadCandidates, runHunt } from '../hunt/index.js';
import { openScoutJournal } from '../journal.js';
import { nightStep, type Shift } from '../night/index.js';
import { admissionMarker } from '../night/queue.js';
import { parseNightSettings } from '../night/settings.js';
import { runReporter } from '../reporter/index.js';
import { runScout } from '../scout/index.js';
import { createNightLog, nightDate, nightLabel } from '../scout/log.js';
import { createRunner, type CaptureRunner } from '../scout/runner.js';
import { previewShip } from '../shipper/preview.js';
import { loadReplies, recordCapture, recordedModels, replayBin, replayCapture, replyFile, type Replies } from './replies.js';
import { demoCommands, loadScan, scoutFile, scoutLabel } from './scanner.js';
import { huntLimit, isolate, name, paths, prepare, recordingTools, type Paths } from './workspace.js';

const neverFetch: typeof fetch = () => { throw new Error('The demo does not use the network.'); };
const labelFile = (p: Paths) => join(p.stateDir, 'recorded-replies.log');
const settingsFor = (p: Paths, replies: Replies) => {
  const { writer, reviewer } = recordedModels(replies);
  return parseNightSettings({ GS_STATE_DIR: p.stateDir, GS_TARGET: name, GS_TIRION_BIN: replayBin,
    GS_WRITER_PROFILE: writer.profile, GS_WRITER_MODEL: writer.model, GS_REVIEWER_PROFILE: reviewer.profile, GS_REVIEWER_MODEL: reviewer.model }, p.project);
};

async function hunt(p: Paths, settings: HuntSettings, runner: CaptureRunner, date: string, showRestart = false,
  admit?: (key: string) => Promise<boolean>) {
  let unfinished: string[] = [];
  const outcomes = await runHunt(p.project, settings, huntLimit, runner, (items) => {
    unfinished = items.map(({ error }) => error ?? 'not attempted');
  }, { night: date, showRestart, ...(admit ? { admit } : {}) });
  if (outcomes.length === 0 || unfinished.some((reason) => reason !== 'not attempted')) {
    const failure = unfinished.find((reason) => reason !== 'not attempted');
    throw new Error(failure ?? 'Demo Hunt did not finish a survivor.');
  }
  return outcomes;
}

function stopBeforeFirstReply(): Promise<never> {
  return new Promise((_, reject) => {
    if (!process.send) { reject(new Error('Demo Hunt is missing its parent process.')); return; }
    process.once('disconnect', () => { reject(new Error('Demo Hunt lost its parent process.')); });
    process.send('baseline finished');
  });
}

async function huntWorker(p: Paths, recordings: string, date: string, interrupt: boolean) {
  const replies = loadReplies(replyFile(recordings));
  const recorded = loadScan(scoutFile(recordings), p.sample);
  const runner = demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { recorded });
  const night = createNightLog(p.project, date, name);
  const settings = settingsFor(p, replies);
  const replay = replayCapture('demo', runner, replies, join(p.stateDir, 'writer-replay.patch'), (role, label) => {
    const text = `${role}: ${label}`;
    console.log(text);
    night.write(role, label);
    appendFileSync(labelFile(p), `${text}\n`);
  }, interrupt ? stopBeforeFirstReply : undefined);
  const journal = await openScoutJournal(p.stateDir, `night-phase:${name}`, date);
  try {
    const outcomes = await hunt(p, settings.hunt, { ...runner, capture: (request) => replay.capture(request) }, date, !interrupt, async (key) => {
      await nightStep(journal, `demo${admissionMarker}${key}`, () => true);
      return true;
    });
    if (!replay.complete()) throw new Error('Demo Hunt left unused recorded replies; record the demo again.');
    for (const outcome of outcomes) {
      const evidence = outcome.attempts.at(-1)?.verification;
      if (evidence?.verdict === 'accepted') console.log(`Verifier: ${evidence.evidence}`);
      if (outcome.review) console.log(`Reviewer: ${outcome.review.decision}.`);
    }
  } finally { journal.close(); }
}

function launchHunt(p: Paths, recordings: string, date: string, interrupt: boolean) {
  const worker = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [worker, interrupt ? 'interrupt' : 'resume', p.root, p.work, recordings, date],
    { cwd: p.project, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  return new Promise<void>((resolve, reject) => {
    let killed = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Demo Hunt timed out.')); }, 180_000);
    child.on('message', (message: unknown) => {
      if (!interrupt || killed || message !== 'baseline finished') return;
      killed = child.kill('SIGKILL');
      if (killed) {
        const text = 'Killed Hunt after it finished and journaled the baseline tests.';
        console.log(text);
        createNightLog(p.project, date, name).write('system', text);
      }
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (interrupt ? killed && signal === 'SIGKILL' : code === 0) resolve();
      else reject(new Error(interrupt ? 'Demo Hunt stopped before the restart checkpoint.' : 'Demo Hunt did not finish after restarting.'));
    });
  });
}

async function record(p: Paths, recordings: string) {
  const huntSettings = { ...loadHuntSettings('.env', p.root), stateDir: p.stateDir, target: name };
  const head = await prepare(p);
  const stryker = await recordingTools(p);
  const runner = demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { stryker });
  console.log('Scout: running real Stryker on the sample library.');
  await runScout(p.project, huntSettings, runner, () => Promise.resolve(head));
  const { sha, batchIds } = loadCandidates(p.stateDir, name);
  const batch = batchIds?.[0];
  if (!sha || !batch) throw new Error('Stryker did not finish the sample scan.');
  const report = join(p.stateDir, 'reports', name, sha, `${batch.replaceAll(':', '-')}.json`);
  const recorded = loadScan(report, p.sample);
  const replies: Replies = { version: 1, calls: [] };
  console.log('Hunt: recording real Writer and Reviewer replies.');
  const verifier = demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { recorded });
  const outcomes = await hunt(p, huntSettings, { ...verifier, capture: recordCapture(verifier, huntSettings, replies.calls) }, nightDate(Date.now()));
  if (!outcomes.some(({ verdict }) => verdict === 'approved')) throw new Error('The recording did not produce an approved test; see the temporary Hunt log and try again.');
  recordedModels(replies);
  mkdirSync(recordings, { recursive: true });
  writeFileSync(scoutFile(recordings), readFileSync(report));
  writeFileSync(replyFile(recordings), `${JSON.stringify(replies, null, 2)}\n`);
  console.log(`Recordings saved in ${recordings}.`);
}

async function demo(p: Paths, recordings: string) {
  const replies = loadReplies(replyFile(recordings));
  const recorded = loadScan(scoutFile(recordings), join(p.root, 'demo', name));
  const start = Date.now();
  const date = nightDate(start);
  const shift: Shift = { date, start, deadline: start + 180_000, max: huntLimit, roundSize: huntLimit, rehearsal: true };
  const head = await prepare(p);
  const settings = settingsFor(p, replies);
  const runner = demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { recorded });
  const night = createNightLog(p.project, date, name);
  console.log(`Scout: ${scoutLabel} for the sample library.`);
  night.write('scout', scoutLabel);
  await runScout(p.project, settings.hunt, runner, () => Promise.resolve(head));
  const { sha, batchIds } = loadCandidates(p.stateDir, name);
  if (!sha || !batchIds?.length) throw new Error('Scout could not load the recorded Stryker results.');
  await launchHunt(p, recordings, date, true);
  console.log('Restarting Hunt in the same state folder.');
  await launchHunt(p, recordings, date, false);
  const restart = readFileSync(night.file, 'utf8').split('\n').find((line) => line.includes('picked up again,'));
  if (restart) console.log(restart);

  if (settings.ship.mode !== 'local') throw new Error('The demo only previews local patches.');
  const previews = await previewShip(p.project, settings.ship, date);
  for (const text of previews) console.log(`Shipper: ${text}`);
  const journal = await openScoutJournal(p.stateDir, `night-phase:${name}`, date);
  try {
    await nightStep(journal, 'scout', () => ({ sha, batchIds }));
    await nightStep(journal, 'analyst', () => ({ note: 'The demo showcases one sample survivor; other survivors can be covered by the same test.' }));
    await runReporter(p.project, settings, journal, shift, runner, neverFetch, { scout: scoutLabel, previews,
      replies: readFileSync(labelFile(p), 'utf8').trimEnd().split('\n') });
  } finally { journal.close(); }
  console.log(`Morning report: ${join(p.project, 'runs', `report-${nightLabel(date, name)}.html`)}`);
  console.log(readFileSync(night.file, 'utf8').trimEnd().split('\n').at(-1));
}

const [mode, root, work, recordings, date] = process.argv.slice(2);
try {
  if (!root || !work || !recordings) throw new Error('Start the demo with npm run demo.');
  const p = paths(root, work);
  isolate(work, mode !== 'record');
  if (mode === 'demo') await demo(p, recordings);
  else if (mode === 'record') await record(p, recordings);
  else if (date && (mode === 'interrupt' || mode === 'resume')) await huntWorker(p, recordings, date, mode === 'interrupt');
  else throw new Error('Start the demo with npm run demo.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}