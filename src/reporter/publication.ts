import { join } from 'node:path';
import { isOmegaEvidenceProofReceipt } from '@future-agi/omega-core';
import { openProofLedger } from '../ledger.js';
import type { Runner } from '../scout/runner.js';
import { commitPattern } from '../scout/setup.js';
import type { Facts, Incident } from './facts.js';

export async function withLineAges(holes: Facts['holes'], checkout: string, runner: Runner): Promise<Facts['holes']> {
  const cache = new Map<string, number | undefined>();
  const result: Facts['holes'] = [];
  for (const hole of holes) {
    const { base, file, line } = hole;
    if (!base || !commitPattern.test(base) || !file || !line || !Number.isSafeInteger(line) || line < 1) {
      result.push(hole);
      continue;
    }
    const id = JSON.stringify([base, file, line]);
    if (!cache.has(id)) {
      const n = String(line);
      const output = await runner.run({ command: 'git', args: ['blame', '--porcelain', '-L', `${n},${n}`, base, '--', file], cwd: checkout }).catch(() => '');
      const seconds = /^committer-time (-?\d+)\r?$/m.exec(output)?.[1];
      const zone = /^committer-tz ([+-])(\d{2})(\d{2})\r?$/m.exec(output);
      const offset = zone ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) * 60 : 0;
      const year = seconds === undefined ? NaN : new Date((Number(seconds) + offset) * 1000).getUTCFullYear();
      cache.set(id, Number.isFinite(year) ? year : undefined);
    }
    const year = cache.get(id);
    result.push(year === undefined ? hole : { ...hole, year });
  }
  return result;
}

export function scoutPackage(stateDir: string, target: string, packageDir: string) {
  return join(stateDir, 'work', target, 'scout', packageDir);
}

export function withReceipts({ shipping, target }: Facts, stateDir: string): Facts['shipping'] {
  if (!shipping.length) return shipping;
  const ledger = openProofLedger(stateDir);
  try {
    const entries = ledger.list().filter(({ decision }) => decision.subject.kind === 'graveyard-shift-shipment');
    return shipping.map((item) => {
      if (item.pending || !item.sha) return item;
      const entry = entries.find(({ decision }) => {
        const receipt = decision.metadata?.evidenceProofReceipt;
        return decision.subject.ref === item.sha && isOmegaEvidenceProofReceipt(receipt) && receipt.metadata?.target === target &&
          receipt.metadata.url === item.pr.url;
      });
      return entry ? { ...item, receiptId: entry.decision.id } : item;
    });
  } finally { ledger.close?.(); }
}

const day = 86_400_000;

function readLog(text: string, start: number) {
  const [header, ...lines] = text.split(/\r?\n/);
  const zone = /\(UTC([+-])(\d{2}):(\d{2})\)/.exec(header ?? '');
  if (!zone) return [];
  const offset = (Number(zone[2]) * 60 + Number(zone[3])) * 60_000 * (zone[1] === '-' ? -1 : 1);
  let previous = start;
  return lines.flatMap((line) => {
    const row = /^(\d{2}):(\d{2}):(\d{2})\s+(\S+)\s+(.+)$/.exec(line);
    if (!row?.[4] || !row[5]) return [];
    const clock = (Number(row[1]) * 3600 + Number(row[2]) * 60 + Number(row[3])) * 1000;
    const midnight = Math.floor((previous + offset) / day) * day - offset;
    const guess = midnight + clock;
    const time = guess + Math.round((previous - guess) / day) * day;
    previous = time;
    return [{ time, role: row[4], text: row[5] }];
  });
}

export function publicationLog(facts: Facts, text: string) {
  const rows = readLog(text, facts.shift.start);
  const where = (pattern: RegExp) => rows.find(({ text }) => pattern.test(text));
  const scan = where(/\b(?:scan|scout)\b.*\b(?:finished|complete[d]?)\b/i) ?? rows.find(({ role }) => role === 'analyst');
  const kill = rows.find(({ role, text }) => role === 'verifier' && / -> accepted(?: |$)/.test(text));
  const stops = [...facts.pauses.map(({ start, end }) => ({ start, end: end ?? facts.finished, pattern: /^paused:/i })),
    ...facts.waits.filter(({ phase }) => phase === 'network').map(({ start, end }) => ({ start, end, pattern: /^network unavailable/i }))]
    .sort((a, b) => (b.end - b.start) - (a.end - a.start));
  const worst = where(/signed out|isn.t signed in|sign.in expired/i) ?? stops.map(({ start, pattern }) =>
    rows.find(({ time, text }) => Math.abs(time - start) < 5000 && pattern.test(text))).find(Boolean)
    ?? where(/night restarted|permission|paused|stopped|failed/i);
  const pr = rows.findLast(({ role, text }) => role === 'shipper' && / -> (?:PR #\d+|local PR) opened\b/.test(text));
  const logFrames = [...new Set([scan, kill, worst, pr])].flatMap((row) => row ? [{ time: row.time, text: row.text }] : []);
  // A replay count belongs to the restart that precedes it, not to an earlier one in the same night.
  const restartRows = rows.filter(({ text }) => /^night restarted at /i.test(text));
  const restarts: Incident[] = restartRows.map(({ time }, index) => {
    const next = restartRows[index + 1]?.time ?? Infinity;
    const kept = rows.filter((row) => row.time >= time && row.time < next)
      .map(({ text }) => /picked up again, ([1-9]\d*) finished steps kept/.exec(text)?.[1]).find(Boolean);
    return { time, text: `Restarted after the process was stopped${kept ? `; ${kept} finished steps kept, nothing redone among those steps` : ''}.` };
  });
  return { logFrames, restarts };
}
