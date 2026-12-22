import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadHuntSettings, type HuntSettings } from '../config.js';
import { loadCandidates, runHunt, type HuntOptions } from '../hunt/index.js';
import type { Outcome } from '../hunt/results.js';
import { openScoutJournal } from '../journal.js';
import { nightStep, type Shift } from '../night/index.js';
import { admissionMarker } from '../night/queue.js';
import { parseNightSettings } from '../night/settings.js';
import { runReporter } from '../reporter/index.js';
import { projectDemoScore } from '../reporter/measure.js';
import { runScout } from '../scout/index.js';
import { counted, createNightLog, localDate, nightLabel } from '../scout/log.js';
import { survivorKey } from '../scout/survivors.js';
import { createRunner, type CaptureRunner } from '../scout/runner.js';
import { previewShip } from '../shipper/preview.js';
import { loadReplies, recordCapture, recordedModels, replayBin, replayCapture, replyFile, type Replies } from './replies.js';
import { demoCommands, loadScan, scoutFile, scoutLabel } from './scanner.js';
import { checkWorkFolder, huntLimit, isolate, name, paths, prepare, recordingTools, type Paths } from './workspace.js';
import { demoRedactor } from './paths.js';
import { demoApprovals } from './report.js';

const neverFetch: typeof fetch = () => { throw new Error('The demo does not use the network.'); };
const labelFile = (p: Paths) => join(p.stateDir, 'recorded-replies.log');
const settingsFor = (p: Paths, replies: Replies) => {
  const { writer, reviewer } = recordedModels(replies);
  return parseNightSettings({ GS_STATE_DIR: p.stateDir, GS_TARGET: name, GS_TIRION_BIN: replayBin,
    GS_WRITER_PROFILE: writer.profile, GS_WRITER_MODEL: writer.model, GS_REVIEWER_PROFILE: reviewer.profile, GS_REVIEWER_MODEL: reviewer.model }, p.project);
};

async function hunt(p: Paths, settings: HuntSettings, runner: CaptureRunner, options: HuntOptions) {
  let unfinished: string[] = [];
  const outcomes = await runHunt(p.project, settings, huntLimit, runner, (items) => {
    unfinished = items.map(({ error }) => error ?? 'not attempted');
  }, options);
  if (outcomes.length === 0 || unfinished.some((reason) => reason !== 'not attempted')) {
    const failure = unfinished.find((reason) => reason !== 'not attempted');
    throw new Error(failure ?? 'Demo Hunt did not finish a survivor.');
  }
  return outcomes;
}

async function pause(message: string) {
  console.log(`${message} (demo pause)`);
  await delay(2_000);
}

function outcomesIn(state: string): Outcome[] {
  return readFileSync(join(state, 'outcomes.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Outcome);
}

function stopBetweenSurvivors(finished: number): Promise<never> {
  return new Promise((_, reject) => {
    if (!process.send) { reject(new Error('Demo Hunt is missing its parent process.')); return; }
    process.once('disconnect', () => { reject(new Error('Demo Hunt lost its parent process.')); });
    process.send(finished);
  });
}

async function huntWorker(p: Paths, recordings: string, date: string, interrupt: boolean) {
  const replies = loadReplies(replyFile(recordings));
  const recorded = loadScan(scoutFile(recordings), p.sample);
  const runner = demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { recorded });
  const night = createNightLog(p.project, date, name);
  const settings = settingsFor(p, replies);
  const redact = demoRedactor(p.work, p.root);
  const cursor = interrupt ? 0 : readFileSync(labelFile(p), 'utf8').trimEnd().split('\n').length;
  const replay = replayCapture('demo', runner, replies, join(p.stateDir, 'writer-replay.patch'), (role, label) => {
    const text = redact(`${role}: ${label}`);
    console.log(text);
    night.write(role, redact(label));
    appendFileSync(labelFile(p), `${text}\n`);
  }, () => pause('Next recorded model reply'), cursor);
  const journal = await openScoutJournal(p.stateDir, `night-phase:${name}`, date);
  try {
    let admitted: string | undefined;
    let first = true;
    await hunt(p, settings.hunt, { ...runner, capture: (request) => replay.capture(request) }, {
      night: date, showRestart: !interrupt,
      async admit(key) {
        if (first && !interrupt) {
          const restart = readFileSync(night.file, 'utf8').split('\n').find((line) => line.includes('picked up again,'));
          if (!restart) throw new Error('Demo Hunt did not log its restart.');
          console.log(restart);
        }
        if (!first && interrupt) {
          const finished = outcomesIn(p.stateDir).length;
          if (finished > 0) {
            await runner.close();
            await stopBetweenSurvivors(finished);
          }
        }
        first = false;
        admitted = key;
        await nightStep(journal, `demo${admissionMarker}${key}`, () => true);
        return true;
      },
      onResult(key, kind) {
        // Replayed verdicts keep their original log entries; display only newly completed work.
        if (key === admitted && kind === 'finished') {
          const outcome = outcomesIn(p.stateDir).findLast((item) => item.key === key);
          const evidence = outcome?.attempts.at(-1)?.verification;
          if (evidence?.verdict === 'accepted') console.log(`Verifier: ${redact(evidence.evidence)}`);
          if (outcome?.review) console.log(`Reviewer: ${outcome.review.decision} (${outcome.verdict}).`);
        }
        return Promise.resolve();
      },
    });
    if (interrupt) throw new Error('Demo Hunt finished before it could be interrupted between survivors.');
    if (!replay.complete()) throw new Error('Demo Hunt left unused recorded replies; record the demo again.');
  } finally {
    journal.close();
    await runner.close();
  }
}

type SpawnHunt = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export function launchHunt(p: Paths, recordings: string, date: string, interrupt: boolean, spawnWorker: SpawnHunt = spawn) {
  const worker = fileURLToPath(import.meta.url);
  const child = spawnWorker(process.execPath, [worker, interrupt ? 'interrupt' : 'resume', p.root, p.work, recordings, date],
    { cwd: p.project, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  return new Promise<void>((resolve, reject) => {
    let killed = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Demo Hunt timed out.')); }, 180_000);
    child.on('message', (message: unknown) => {
      if (!interrupt || killed || typeof message !== 'number' || !Number.isSafeInteger(message) || message < 1) return;
      killed = child.kill('SIGKILL');
      if (killed) {
        const text = `Killed Hunt after it finished and journaled ${counted(message, 'survivor')}; more survivors remain.`;
        console.log(text);
        createNightLog(p.project, date, name).write('system', text);
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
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
  const total = recorded.survivors.length;
  if (total < 4 || total > huntLimit) throw new Error(`Expected 4–6 sample survivors; Stryker found ${String(total)}.`);
  const redact = demoRedactor(p.work, p.root);
  const replies: Replies = { version: 1, calls: [] };
  console.log('Hunt: recording real Writer and Reviewer replies.');
  const verifier = demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { recorded });
  const date = localDate(Date.now());
  createNightLog(p.project, date, name, undefined, true);
  const outcomes = await hunt(p, huntSettings, { ...verifier, capture: recordCapture(verifier, huntSettings, replies.calls, redact) }, { night: date, showRestart: false })
    .finally(() => verifier.close());
  if (outcomes.filter(({ verdict }) => verdict === 'approved').length < 2 ||
      !outcomes.some(({ verdict }) => verdict === 'equivalent' || verdict === 'unrealistic')) {
    throw new Error('The recording needs at least two approved tests and an accepted equivalent or left-alone claim. See the temporary Hunt log and try again.');
  }
  recordedModels(replies);
  mkdirSync(recordings, { recursive: true });
  writeFileSync(scoutFile(recordings), `${recorded.text}\n`);
  writeFileSync(replyFile(recordings), `${JSON.stringify(replies, null, 2)}\n`);
  console.log(`Recordings saved in ${relative(p.root, recordings).replaceAll('\\', '/')}.`);
}

const demoSteps = { pause, launchHunt, demoCommands, prepare };

export async function runDemo(p: Paths, recordings: string, steps: Partial<typeof demoSteps> = {}) {
  const flow = { ...demoSteps, ...steps };
  const replies = loadReplies(replyFile(recordings));
  const recorded = loadScan(scoutFile(recordings), join(p.root, 'demo', name));
  const start = Date.now();
  const date = localDate(start);
  const shift: Shift = { date, start, deadline: start + 180_000, max: huntLimit, roundSize: huntLimit, rehearsal: true };
  const head = await flow.prepare(p);
  const settings = settingsFor(p, replies);
  const runner = flow.demoCommands(createRunner(p.stateDir), p.modules, p.stateDir, p.scout, p.sample, { recorded });
  try {
    await finishDemo(p, recordings, { flow, runner, recorded, date, shift, head, settings });
  } finally { await runner.close(); }
}

async function finishDemo(p: Paths, recordings: string, { flow, runner, recorded, date, shift, head, settings }: {
  flow: typeof demoSteps; runner: ReturnType<typeof demoCommands>; recorded: ReturnType<typeof loadScan>;
  date: string; shift: Shift; head: string; settings: ReturnType<typeof settingsFor>;
}) {
  const night = createNightLog(p.project, date, name, undefined, true);
  console.log(`Scout: ${scoutLabel} for the sample library.`);
  night.write('scout', scoutLabel);
  await runScout(p.project, settings.hunt, runner, () => Promise.resolve(head));
  const { sha, batchIds, survivors } = loadCandidates(p.stateDir, name);
  if (!sha || !batchIds?.length) throw new Error('Scout could not load the recorded Stryker results.');
  await flow.pause(`Scout found ${counted(survivors.length, 'survivor')}. Hunt is next.`);
  await flow.launchHunt(p, recordings, date, true);
  await flow.pause('Restarting Hunt in the same state folder.');
  night.write('system', `night restarted at ${new Date().toISOString()}`);
  await flow.launchHunt(p, recordings, date, false);

  if (settings.ship.mode !== 'local') throw new Error('The demo only previews local patches.');
  const previews = await previewShip(p.project, settings.ship, date);
  const scanned = new Set(survivors.map(survivorKey));
  const outcomes = outcomesIn(p.stateDir);
  const killedKeys = [...new Set(outcomes.flatMap(({ key, verdict, attempts }) => {
    const verification = attempts.at(-1)?.verification;
    return verdict === 'approved' && verification?.verdict === 'accepted' ? [key, ...(verification.killed ?? [])] : [];
  }))].filter((key) => scanned.has(key));
  const approvals = demoApprovals(p.stateDir, name, previews, outcomes, recorded.report, killedKeys);
  for (const text of previews) console.log(`Shipper: ${text}`);
  const journal = await openScoutJournal(p.stateDir, `night-phase:${name}`, date);
  try {
    await nightStep(journal, 'scout', () => ({ sha, batchIds }));
    await nightStep(journal, 'analyst', () => ({ note: `Scout found ${counted(survivors.length, 'survivor')} in the sample library.` }));
    await runReporter(p.project, settings, journal, shift, runner, neverFetch, {
      facts: { scout: scoutLabel, previews, killedKeys, approvals, replies: readFileSync(labelFile(p), 'utf8').trimEnd().split('\n') },
      measurement: projectDemoScore(recorded.report, killedKeys), redact: demoRedactor(p.work, p.root),
    });
  } finally { journal.close(); }
  console.log(`Demo report: project/runs/report-${nightLabel(date, name)}.html (relative to the demo folder)`);
  console.log(readFileSync(night.file, 'utf8').trimEnd().split('\n').at(-1));
}

export async function main(args: readonly string[]) {
  const [mode, root, work, recordings, date] = args;
  try {
    if (!root || !work || !recordings) throw new Error('Start the demo with npm run demo.');
    const p = paths(root, work);
    checkWorkFolder(p);
    isolate(work, mode !== 'record');
    if (mode === 'demo') await runDemo(p, recordings);
    else if (mode === 'record') await record(p, recordings);
    else if (date && (mode === 'interrupt' || mode === 'resume')) await huntWorker(p, recordings, date, mode === 'interrupt');
    else throw new Error('Start the demo with npm run demo.');
    return 0;
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.error(work && root ? demoRedactor(work, root)(text) : text);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main(process.argv.slice(2));
  if (code) process.exitCode = code;
}