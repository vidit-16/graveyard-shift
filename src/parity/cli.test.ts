import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import type { Outcome } from '../hunt/results.js';
import { openProofLedger, recordShipment, recordVerdict, verifyLedger } from '../ledger.js';
import type { Fetch } from '../shipper/remote.js';
import { main } from './cli.js';

const links = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  // Model junction resolution without needing permission to create reparse points on Windows.
  return { ...fs, realpathSync: (path: string) => fs.realpathSync(links.get(path) ?? path) };
});

const date = '2026-12-20';
const metrics = { judged: 2, approvedTests: 2, prs: 1, killed: 1 };
const url = 'https://github.com/example/fork/pull/4';
const head = `graveyard-shift/${date}/add`;
const file = 'src/add/index.ts';
const key = `${file}:5:2`;
const base = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const model = { profile: 'fixture', model: 'fixture' };
const review = { model: model.model, promptHash: 'review', decision: 'approve', reason: 'Verified', calls: [] } as const;
const claim: Outcome = { key, target: 'date-fns', sha: base, promptHash: 'demo', verdict: 'approved', review: { ...review, calls: [] },
  attempts: [{ number: 1, writer: { answer: '', tokens: {}, subscription_covered_usd_micros: null }, writerModel: model.model, review: { ...review, calls: [] },
    verification: { verdict: 'accepted', failedCheck: null, evidence: 'Killed.', addedTests: 2 } }] };
const report = () => ({ target: 'date-fns', shift: { date, start: Date.parse(`${date}T23:59:00.500Z`) },
  finished: Date.parse('2026-12-21T00:02:00.500Z'), counts: { ...metrics }, outcomes: [
    { key, label: 'add 5:2', verdict: 'approved', approvedTests: 2 },
    { key: `${file}:6:2`, label: 'add 6:2', verdict: 'equivalent', approvedTests: null },
  ], shipping: [{ pr: { number: 4, url } }] });
const lines = [
  `Graveyard Shift — night of ${date} (UTC+00:00)`,
  '23:59:00  system    shift started',
  '23:59:30  shipper   add -> 2 tests combined, 1 survivor killed',
  '00:00:30  shipper   add -> PR #4 opened, SonarQube passed',
  '00:01:00  system    still working: 2 survivors judged, 2 tests approved, 1 PR open',
  '00:02:00  system    Report written: report.html; shift 23:59:00–00:02:00 local (0h 3m 0s); 2 survivors judged, 2 tests approved, 1 PR, 1 mutant killed.',
].join('\n');

let dir: string;
let state: string;
let print: MockInstance<typeof console.log>;
const writeReport = (data: ReturnType<typeof report> & { counts: { settledEarlier?: number; settledEarlierByVerdict?: Record<string, number> } } = report()) => { writeFileSync(join(dir, 'runs', `report-${date}.json`), JSON.stringify(data)); };
const writeLog = (text = lines) => { writeFileSync(join(dir, 'runs', `night-${date}.log`), text); };
const offline = () => main(['--offline'], dir);

beforeEach(() => {
  // Parity checks resolved paths, which may differ from tmpdir() on macOS.
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'gs-parity-test-'));
  state = join(dir, 'state');
  mkdirSync(join(dir, 'runs'));
  vi.stubEnv('GS_STATE_DIR', 'state');
  vi.stubEnv('GS_TARGET', 'date-fns');
  vi.stubEnv('GS_SHIP_REPO', 'example/fork');
  vi.stubEnv('GS_SONAR_PROJECT', 'fixture');
  vi.stubEnv('GS_GITHUB_TOKEN', '');
  vi.stubEnv('GS_SONAR_TOKEN', '');
  print = vi.spyOn(console, 'log').mockImplementation(() => {});
  writeLog();
  writeReport();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${date}T23:59:45Z`));
  const ledger = openProofLedger(state);
  try {
    recordVerdict(ledger, claim, 'diff --git a/test.ts b/test.ts\n', model, model);
    recordVerdict(ledger, { ...claim, key: `${file}:6:2`, verdict: 'equivalent', review: null, attempts: [{ number: 1,
      writer: { answer: 'Equivalent.', tokens: {}, subscription_covered_usd_micros: null }, writerModel: model.model,
      verification: null, claim: { verdict: 'equivalent-claimed', explanation: 'Equivalent.' } }] }, null, model, model);
    recordShipment(ledger, claim.target, 'github:example/fork', { file, head, sha, pr: { number: 4, url },
      survivors: [key], gate: 'passed', dropped: [] }, base);
  } finally { ledger.close?.(); }
});

afterEach(() => {
  links.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('uses the latest dated report, compares across midnight, and skips the network offline', async () => {
  writeFileSync(join(dir, 'runs', 'report-2026-12-19.json'), '{}');
  const fetcher = vi.fn<Fetch>();
  expect(await main(['--offline'], dir, fetcher)).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(print.mock.calls.flat()).toEqual(['Ledger: ok (3 entries)', 'Counts: ok', 'Verdicts: ok',
    'GitHub: skipped (--offline)', 'Outcome totals: ok', 'Time span: ok']);
});

const modernFooter = '00:02:03  system    Night over: report.html written; exit status 0; shift 23:59:00–00:02:03 local (0h 3m 2s); 2 survivors judged, 1 mutant killed, 2 tests approved, 1 PR.';
const modernLog = [...lines.split('\n').slice(0, -2), modernFooter].join('\n');

it('uses the new closing line as the authoritative total even without a heartbeat', async () => {
  writeLog(modernLog);
  expect(await offline()).toBe(0);
  expect(print).toHaveBeenCalledWith('Counts: ok');
  expect(print).toHaveBeenCalledWith('Time span: ok');
});

it('keeps prior-night skips out of parity totals', async () => {
  writeReport({ ...report(), counts: { ...metrics, settledEarlier: 1, settledEarlierByVerdict: { equivalent: 1 } } });
  writeLog(modernLog.replace('23:59:30', '23:59:10  system    1 survivor skipped: settled by the earlier night (1 equivalent)\n23:59:30'));
  expect(await offline()).toBe(0);
  for (const line of ['Counts: ok', 'Verdicts: ok', 'Outcome totals: ok']) expect(print).toHaveBeenCalledWith(line);
});

it.each([
  [modernLog.replace('1 mutant killed', '2 mutants killed'), 'closing line killed = 2, report = 1'],
  [modernLog.replaceAll('00:02:03', '00:01:59'), 'closing time is before the report finish'],
  [modernLog.replace('shift 23:59:00', 'shift 23:59:01'), 'closing line shift start does not match the report'],
  [modernLog.replace('0h 3m 2s', '0h 3m 5s'), 'closing line shift duration does not match'],
  [modernLog.replace('–00:02:03', '–00:02:04'), 'Closing line shift end does not match its timestamp'],
  [modernLog.replace('exit status 0', 'exit status 1'), 'Invalid closing line report result or exit status'],
  [modernLog.replace('Night over: report.html written; exit status 0', 'Report failed: disk full; retry failed; exit status 1'), 'closing line says the report failed'],
  [`${modernLog}\n00:02:04  system    unexpected event`, 'Closing line is not the last line of the log'],
])('rejects a mismatching closing line (%#)', async (text, issue) => {
  writeLog(text);
  expect(await offline()).toBe(1);
  expect(print).toHaveBeenCalledWith(expect.stringContaining(issue));
});

it.each([1, 2])('counts a legacy approval as one test when the report counts %i', async (approvedTests) => {
  const data = report();
  data.counts.approvedTests = approvedTests;
  data.outcomes[0] = { key, label: 'add 5:2', verdict: 'approved', approvedTests };
  writeReport(data);
  writeLog(approvedTests === 1 ? lines.replaceAll('2 tests approved', '1 test approved') : lines);

  const legacy = join(dir, 'legacy');
  const ledger = openProofLedger(legacy);
  try {
    for (const { decision } of verifyLedger(state, {}).entries) {
      ledger.record(decision.subject.id === key ? { ...decision, metadata: {
        evidenceProofReceipt: { metadata: { target: claim.target, verdict: 'approved' } },
      } } : decision);
    }
  } finally { ledger.close?.(); }

  expect(await main(['--offline', '--state-dir', legacy], dir)).toBe(approvedTests === 1 ? 0 : 1);
  const status = approvedTests === 1 ? 'ok' : 'ledger approvedTests = 1, report = 2';
  expect(print).toHaveBeenCalledWith(`Counts: ${status} (ledger approvedTests counted from approved verdicts where not recorded)`);
});

it('fails chain verification for a changed ledger row', async () => {
  const db = new DatabaseSync(join(state, 'proof-ledger.sqlite'));
  try { db.exec("UPDATE omega_promotion_ledger_entries SET payload_json = json_set(payload_json, '$.decision.reason', 'changed') WHERE row_seq = 1"); }
  finally { db.close(); }
  expect(await offline()).toBe(1);
  expect(print).toHaveBeenCalledWith(expect.stringContaining('content_hash_mismatch'));
});

it('distinguishes stale heartbeat, closing line and report totals', async () => {
  writeLog(lines.replace('2 survivors judged, 2 tests approved, 1 PR open', '1 survivor judged, 2 tests approved, 1 PR open')
    .replace('1 PR, 1 mutant killed.', '1 PR, 2 mutants killed.'));
  expect(await offline()).toBe(1);
  expect(print).toHaveBeenCalledWith('Counts: last still working line judged = 1, report = 2; closing line killed = 2, report = 1');
});

it('names both missing and extra verdicts and reports changed verdicts', async () => {
  const data = report();
  data.outcomes[0] = { key, label: 'add 5:2', verdict: 'covered', approvedTests: 2 };
  data.outcomes[1] = { key: `${file}:7:2`, label: 'add 7:2', verdict: 'equivalent', approvedTests: null };
  writeReport(data);
  expect(await offline()).toBe(1);
  expect(print).toHaveBeenCalledWith(`Verdicts: add 5:2: report covered, ledger approved; add 7:2: missing from ledger (equivalent); add 6:2 [${file}:6:2]: extra in ledger (equivalent)`);
});

it('fails when killed and the other verdicts do not add up', async () => {
  const data = report();
  data.counts.killed = 2;
  writeReport(data);
  expect(await offline()).toBe(1);
  expect(print).toHaveBeenCalledWith(expect.stringContaining('2 killed + 1 other outcomes ≠ 2 judged'));
});

it('does not extend the log to the report finish when the closing line is missing', async () => {
  writeLog(lines.split('\n').slice(0, -1).join('\n'));
  expect(await offline()).toBe(1);
  expect(print).toHaveBeenCalledWith(expect.stringContaining('Time span: report finish 2026-12-21T00:02:00.500Z is outside'));
});

it('accepts explicit paths and does not create a missing ledger', async () => {
  const ledger = join(dir, 'missing.sqlite');
  expect(await main([date, '--offline', '--ledger', ledger, '--report', `runs/report-${date}.json`, '--log', `runs/night-${date}.log`], dir)).toBe(1);
  expect(existsSync(ledger)).toBe(false);
  expect(print).toHaveBeenCalledWith(expect.stringContaining('Ledger: No proof ledger'));
});

it('documents the path boundary without reading any run artifacts', async () => {
  rmSync(join(dir, 'runs'), { recursive: true });
  expect(await main(['--help'], dir)).toBe(0);
  expect(print).toHaveBeenCalledWith(expect.stringContaining('crew folder (including runs/ and local state)'));
});

it.each(['--report', '--log', '--ledger', '--state-dir'])('rejects parent segments and external absolute paths for %s', async (option) => {
  for (const path of ['runs/../state', join(dir + '-other', 'artifact')]) {
    expect(await main(['--offline', option, path], dir)).toBe(1);
    expect(print).toHaveBeenCalledWith(expect.stringContaining(`${option} must be`));
    print.mockClear();
  }
});

it('rejects escaping links for explicit paths and the default runs and state directories', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'gs-parity-outside-'));
  const reportName = `report-${date}.json`;
  const logName = `night-${date}.log`;
  try {
    copyFileSync(join(dir, 'runs', reportName), join(outside, reportName));
    writeFileSync(join(outside, logName), lines);
    const link = join(dir, 'copy');
    mkdirSync(link);
    links.set(link, outside);
    for (const [option, path] of [['--report', join(link, reportName)], ['--log', join(link, logName)],
      ['--ledger', join(link, 'proof-ledger.sqlite')], ['--state-dir', link]] as const) {
      expect(await main(['--offline', option, path], dir)).toBe(1);
      expect(print).toHaveBeenCalledWith(expect.stringContaining(`${option} follows a link outside`));
    }
    vi.stubEnv('GS_STATE_DIR', link);
    print.mockClear();
    expect(await offline()).toBe(1);
    expect(print).toHaveBeenCalledWith(expect.stringContaining('--state-dir follows a link outside'));
    links.set(join(dir, 'runs'), outside);
    expect(await offline()).toBe(1);
    expect(print).toHaveBeenCalledWith(expect.stringContaining('runs/ follows a link outside'));
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

it('accepts in-folder links and external copies named in .env, not a shell-only override', async () => {
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gs-parity-copy-'));
  const reportName = `report-${date}.json`;
  const logName = `night-${date}.log`;
  const ledger = join(outside, 'proof-ledger.sqlite');
  try {
    copyFileSync(join(dir, 'runs', reportName), join(outside, reportName));
    writeFileSync(join(outside, logName), lines);
    copyFileSync(join(state, 'proof-ledger.sqlite'), ledger);
    mkdirSync(join(dir, 'copy'));
    links.set(join(dir, 'copy'), join(dir, 'runs'));
    expect(await main(['--offline', '--report', join('copy', reportName)], dir)).toBe(0);
    const args = ['--offline', '--report', join(outside, reportName), '--ledger', ledger];
    vi.stubEnv('GS_PARITY_ROOTS', outside);
    expect(await main(args, dir)).toBe(1);
    writeFileSync(join(dir, '.env'), `GS_PARITY_ROOTS='${outside}'\n`);
    expect(await main(args, dir)).toBe(0);
    writeFileSync(join(dir, '.env'), `GS_STATE_DIR='${outside}'\n`);
    vi.stubEnv('GS_STATE_DIR', outside);
    expect(await offline()).toBe(0);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

function remote({ bad = false, missing = false, stale = false } = {}) {
  return vi.fn<Fetch>((input) => {
    if (!(input instanceof URL)) throw new Error('Expected a URL');
    const pr = { number: 4, state: bad ? 'closed' : 'open', merged: false, changed_files: bad ? 2 : 1, head: { ref: head, sha } };
    const path = '/repos/example/fork/pulls';
    if (input.pathname === path) {
      // Include a second page, so an unreported PR can only be found by following pagination.
      if (bad && input.searchParams.get('page') === '1') return Promise.resolve(Response.json(Array.from({ length: 100 }, (_value, n) => ({
        number: n + 100, head: { ref: `other-night/${String(n)}` },
      }))));
      return Promise.resolve(Response.json(bad ? [pr, { ...pr, number: 5, head: { ref: `${head}-2` } }] : [pr]));
    }
    if (input.pathname === `${path}/4`) return Promise.resolve(missing ? new Response(null, { status: 404 }) : Response.json(pr));
    if (input.pathname === `${path}/4/files`) return Promise.resolve(Response.json(bad
      ? [{ filename: 'src/add/index.ts' }, { filename: 'src/add/test.ts', previous_filename: 'src/add/production.ts' }]
      : [{ filename: 'src/add/test.ts' }]));
    if (input.pathname === '/api/project_pull_requests/list') return Promise.resolve(Response.json({ pullRequests: [
      { key: '4', commit: { sha: stale ? base : sha }, analysisDate: date, status: { qualityGateStatus: 'OK' } },
    ] }));
    if (input.pathname === '/api/qualitygates/project_status') return Promise.resolve(Response.json({ projectStatus: { status: 'OK' } }));
    throw new Error('Unexpected fixture endpoint');
  });
}

it('checks GitHub without authentication and confirms the head analysis twice', async () => {
  const fetcher = remote();
  expect(await main([date], dir, fetcher)).toBe(0);
  expect(print).toHaveBeenCalledWith('GitHub: ok');
  const analysis = fetcher.mock.calls.filter(([input]) => input instanceof URL && input.pathname === '/api/project_pull_requests/list');
  expect(analysis).toHaveLength(2);
  expect(fetcher.mock.calls.every(([, init]) => !new Headers(init?.headers).has('Authorization'))).toBe(true);
});

it('reports closed unmerged PRs, non-test changes, a stale gate and omitted nightly branches', async () => {
  vi.stubEnv('GS_GITHUB_TOKEN', 'fixture-secret');
  const fetcher = remote({ bad: true, stale: true });
  expect(await main([], dir, fetcher)).toBe(1);
  expect(print).toHaveBeenCalledWith(`GitHub: PR #5 (${head}-2) is missing from the report; PR #4 is not open or merged; PR #4 changes non-test file src/add/index.ts; PR #4 renames non-test file src/add/production.ts; PR #4 SonarQube has no confirmed passing gate for its head`);
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer fixture-secret');
  expect(print.mock.calls.flat().join('\n')).not.toContain('fixture-secret');
});

it('distinguishes a nonexistent PR from a GitHub outage', async () => {
  expect(await main([], dir, remote({ missing: true }))).toBe(1);
  expect(print).toHaveBeenCalledWith('GitHub: PR #4 does not exist or is not accessible');
  vi.stubEnv('GS_GITHUB_TOKEN', 'fixture-secret');
  const unavailable = vi.fn<Fetch>().mockRejectedValue(new Error('network error including fixture-secret'));
  expect(await main([], dir, unavailable)).toBe(1);
  expect(print).toHaveBeenCalledWith('GitHub: GitHub not checked: GitHub request failed.');
  expect(print.mock.calls.flat().join('\n')).not.toContain('fixture-secret');
});
