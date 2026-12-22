import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { journalRecords, type ScoutJournal } from '../journal.js';
import { openProofLedger, recordModelCall, recordReport, verifyLedger } from '../ledger.js';
import { redactLocalPaths } from '../local-paths.js';
import { huntMailbox } from '../mailbox.js';
import { nightStep, type Shift } from '../night/index.js';
import { pauseEnd, pauseHistory } from '../night/limits.js';
import type { NightSettings } from '../night/settings.js';
import { acquireLock, waitForLock } from '../scout/lock.js';
import { createNightLog, finishNightLog, nightLabel, nightLogLock, noteBeforeNightFooter } from '../scout/log.js';
import { createRunner, type CaptureRunner } from '../scout/runner.js';
import { redactSignInFile } from '../tirion.js';
import { collectEvidence, type Facts, type RejectionTime } from './facts.js';
import { discordMessage, notifyDiscord } from './discord.js';
import { measure } from './measure.js';
import { renderReport } from './render.js';
import { renderPage } from './page.js';
import { buildTimeline } from './timeline.js';
import { publicationRestarts, scoutPackage, withLineAges, withReceipts } from './publication.js';

const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const json = (data: Facts) => JSON.stringify(data, (_key, value: unknown) => typeof value === 'string' ? redactLocalPaths(redactSignInFile(value)) : value, 2) + '\n';

function publish(file: string, text: string) {
  // A replay after the files were published must preserve their publication time and seal.
  const hash = digest(text);
  if (existsSync(file) && digest(readFileSync(file)) === hash) return { hash, written: false };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
  return { hash, written: true };
}

type DemoReport = { facts: NonNullable<Facts['demo']>; measurement: Facts['measurement']; redact: (text: string) => string };

async function sealReport(cwd: string, settings: NightSettings, journal: ScoutJournal, shift: Shift, runner: CaptureRunner, fetcher: typeof fetch,
  demo?: DemoReport) {
  const { stateDir, name } = settings;
  const history = pauseHistory(await journalRecords(stateDir, `night-phase:${name}`, shift.date));
  const active = history.at(-1);
  if (active?.end === null) {
    const end = Math.max(active.start, Math.min(Date.now(), shift.deadline));
    await nightStep(journal, `provider-pause:${String(history.length + 1)}`, () => {
      createNightLog(cwd, shift.date, name).write('system', pauseEnd(active, end, 'night finished'));
      return { ...active, end };
    });
  }
  const reviewerAccounts = [settings.plans.reviewer.primary, settings.plans.reviewer.fallback].flatMap((model) => model ? [model.profile.toLowerCase()] : []);
  // Rejection timestamps are for the live layout only, not the published data or Markdown.
  const { firstRejectionTimes = [], ...evidence } = await nightStep(journal, 'report-page-evidence', () => collectEvidence(stateDir, name, shift, reviewerAccounts));
  const holes = await nightStep(journal, 'report-line-ages', () => withLineAges(evidence.holes, scoutPackage(stateDir, name, settings.target.packageDir), runner));
  const measurement = await nightStep(journal, 'report-measurement', () => demo?.measurement ?? measure(cwd, settings, runner, shift.date, evidence.sha, evidence.batchIds, evidence.shipping));
  for (const { id, ...call } of evidence.calls) recordModelCall(stateDir, name, shift.date, id, call);
  const handoff = huntMailbox(stateDir, name, shift.date, 'morning-report', () => {}, undefined, 'night');
  await nightStep(journal, 'report-handoff', () => handoff('shipper', 'reporter', 'report-page-evidence', 'morning-report'));
  const facts = await nightStep(journal, 'report-page-facts', () => {
    const finished = Math.max(shift.start, Date.now());
    const timeline = buildTimeline(shift.start, finished, [...evidence.phaseSpans,
      ...evidence.pauses.map(({ start, end }) => ({ phase: 'pause' as const, start, end })),
      ...evidence.waits.map(({ start, end, phase }) => ({ phase, start, end })),
    ]);
    return { ...evidence, measurement, holes, finished, ledger: verifyLedger(stateDir), timeline,
      ...(demo ? { demo: demo.facts } : {}), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  });
  const release = await waitForLock(nightLogLock(stateDir, shift.date, name));
  try {
    await nightStep(journal, 'report-log-frozen', () => {
      if (demo) {
        const { file } = createNightLog(cwd, shift.date, name);
        publish(file, demo.redact(readFileSync(file, 'utf8')));
      }
      return true;
    });
    await writeReport(cwd, settings, journal, facts, fetcher, firstRejectionTimes, demo?.redact);
  } finally { release(); }
}

async function writeReport(cwd: string, { stateDir, name, target, ship, discordWebhook }: NightSettings, journal: ScoutJournal, facts: Facts,
  fetcher: typeof fetch, rejectionTimes: readonly RejectionTime[], redact?: (text: string) => string) {
  if (await journal.completedResult('report-sealed') !== undefined) return;
  const { shift } = facts;
  const reports = join(cwd, 'runs', `report-${nightLabel(shift.date, name)}`);
  const night = createNightLog(cwd, shift.date, name);
  // Freeze the input before publishing: a crash between writing the receipt and journaling it must replay identical bytes.
  const final: Facts = await nightStep(journal, 'report-publication', async () => {
    const retries = (await journalRecords(stateDir, `night:${name}`, shift.date)).flatMap(({ stepId, status, result, updatedAt }) => {
      if (status !== 'succeeded') return [];
      const time = Date.parse(updatedAt);
      if (stepId.startsWith('restart:') && typeof result === 'string') return [{ time, text: result }];
      return stepId.startsWith('reporter:attempt:') && stepId.endsWith(':failure') ? [{ time, text: `Reporter stopped: ${(result as { reason: string }).reason}` }] : [];
    });
    const restarts = publicationRestarts(facts.shift.start, readFileSync(night.file, 'utf8'));
    const raw = [...facts.incidents, ...retries].filter(({ text }) => !restarts.length || !/^night restarted at \d{4}-/.test(text));
    const incidents = [...new Map([...raw, ...restarts].map((item) => [`${String(item.time)}:${item.text}`, item])).values()];
    const shipping = withReceipts(facts, stateDir).map((item) => {
      if (ship.mode !== 'github' || item.pr.number === null || item.gate !== 'failed') return item;
      const query = new URLSearchParams({ id: ship.sonarProject, pullRequest: String(item.pr.number) });
      return { ...item, sonarUrl: `https://sonarcloud.io/dashboard?${query.toString()}` };
    });
    const pushRemote = ship.mode === 'github' ? `https://github.com/${ship.repo}.git` : pathToFileURL(join(stateDir, 'remote', `${name}.git`)).href;
    const publication = { ...facts, incidents, shipping, ...(!facts.demo ? { pushRemote } : {}), knownIssues: target.knownIssues ?? [], nightLogName: basename(night.file) };
    return redact ? JSON.parse(JSON.stringify(publication, (_key, value: unknown) => typeof value === 'string' ? redact(value) : value)) as Facts : publication;
  });
  const reportName = basename(`${reports}.html`);
  const reportHashes = await nightStep(journal, 'report-written', () => {
    const reportJson = publish(`${reports}.json`, json(final));
    const reportMarkdown = publish(`${reports}.md`, renderReport(final));
    const reportHtml = publish(`${reports}.html`, renderPage(final, undefined, rejectionTimes));
    const republished = reportJson.written || reportMarkdown.written || reportHtml.written;
    finishNightLog(night.file, { reportName, republished }, shift.start, Math.max(final.finished, Date.now()), final.counts,
      final.demo && { ...final.demo, before: final.measurement.before?.percent ?? null, after: final.measurement.after?.percent ?? null });
    return { reportJson: reportJson.hash, reportMarkdown: reportMarkdown.hash, reportHtml: reportHtml.hash };
  });
  const seal = () => {
    const hashes = { ...reportHashes, nightLog: digest(readFileSync(night.file)) };
    recordReport(stateDir, name, shift.date, hashes);
    return hashes;
  };
  if (discordWebhook !== undefined) {
    // Publish a proof receipt before optional delivery. If Discord adds diagnostics, the final receipt covers the updated log.
    await nightStep(journal, 'report-before-discord', seal);
    await notifyDiscord(journal, discordWebhook, () => discordMessage(name, final, reportName), `${reports}.html`, shift.date,
      (message) => { noteBeforeNightFooter(night.file, message); }, fetcher);
  }
  await nightStep(journal, 'report-sealed', seal);
}

export async function runReporter(cwd: string, settings: NightSettings, journal: ScoutJournal, shift: Shift,
  runner = createRunner(settings.stateDir), fetcher = fetch, demo?: DemoReport): Promise<void> {
  const release = acquireLock(join(settings.stateDir, 'hunt-owner.sqlite'));
  try {
    if (!existsSync(join(settings.stateDir, 'proof-ledger.sqlite'))) openProofLedger(settings.stateDir).close?.();
    await sealReport(cwd, settings, journal, shift, runner, fetcher, demo);
  } finally { release(); }
}
