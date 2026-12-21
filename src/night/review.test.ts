import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { runHunt } from '../hunt/index.js';
import { openScoutJournal } from '../journal.js';
import type { Command } from '../scout/runner.js';
import { survivorKey } from '../scout/survivors.js';
import { fixtureRepo, fixtureRunner, mutant, testPath } from '../shipper/fixture.test-support.js';
import { runShip, type ShipResult } from '../shipper/index.js';
import { ModelInterruption, parseTirionResult } from '../tirion.js';
import { claimDeadlineReview, runNight, type NightServices } from './index.js';
import { planCalls } from './limits.js';
import { roundQueue } from './queue.js';
import { parseNightSettings } from './settings.js';

it.each([true, false])('uses the deadline reviewer probe and ships only if it succeeds (%s)', async (healthy) => {
  const cwd = mkdtempSync(join(tmpdir(), 'gs-deadline-review-'));
  try {
    const repo = join(cwd, 'repo');
    const sha = await fixtureRepo(repo);
    mkdirSync(join(cwd, 'targets'));
    mkdirSync(join(cwd, 'templates'));
    writeFileSync(join(cwd, 'targets', 'demo.json'), JSON.stringify({ repo, packageDir: '.', install: 'setup', addStryker: 'setup', testCommand: 'vitest run' }));
    for (const file of ['writer-prompt.md', 'reviewer-prompt.md', 'stryker.gs.mjs.template', 'vitest.stryker.config.ts.template']) {
      writeFileSync(join(cwd, 'templates', file), readFileSync(join('templates', file), 'utf8'));
    }
    const settings = parseNightSettings({ GS_TARGET: 'demo', GS_WRITER_PROFILE: 'fake', GS_WRITER_MODEL: 'writer',
      GS_REVIEWER_PROFILE: 'claude-plan', GS_REVIEWER_MODEL: 'reviewer' }, cwd, ['--for', '2m']);
    const survivor = { ...mutant(1), key: survivorKey(mutant(1)) };
    mkdirSync(settings.stateDir);
    writeFileSync(join(settings.stateDir, 'survivors.json'), JSON.stringify({ sha, survivors: [survivor] }));
    const health = vi.fn(() => healthy ? Promise.resolve(parseTirionResult(reply('ok')))
      : Promise.reject(new ModelInterruption('provider', "Claude Code's sign-in has expired")));
    const modelCalls: string[] = [];
    const fixture = fixtureRunner();
    const refs = new Map<string, string>();
    const run = (command: Command) => {
      const ref = command.args.at(-1) ?? '';
      if (command.args[0] === 'clone') {
        cpSync(repo, ref, { recursive: true });
        return Promise.resolve('');
      }
      if (command.args[0] === 'ls-remote') return Promise.resolve(refs.has(ref) ? `${refs.get(ref) ?? ''}\t${ref}\n` : '');
      if (command.args[0] === 'push') {
        const [commit, head] = ref.split(':');
        if (!commit || !head) throw new Error('Expected a commit and destination ref.');
        refs.set(head, commit);
        return Promise.resolve('');
      }
      return fixture.run(command);
    };
    const runner = { run, capture: vi.fn(({ tirionRole, cwd }: { tirionRole?: string; cwd: string }) => {
      const firstReview = !modelCalls.includes('reviewer');
      modelCalls.push(tirionRole ?? 'unknown');
      if (tirionRole === 'writer') writeFileSync(join(cwd, testPath), 'old\ntest 1\nend\n');
      const stdout = tirionRole === 'writer' ? reply('Adds a regression test.')
        : firstReview ? JSON.stringify({ outcome: { status: 'failed' }, error: "Claude Code isn't signed in" })
          : reply(JSON.stringify({ decision: 'approve', reason: 'Valid regression.' }));
      return Promise.resolve({ stdout, stderr: '', signal: null, code: tirionRole === 'reviewer' && firstReview ? 1 : 0 });
    }) };
    let now = Date.now();
    const waits: number[] = [];
    const phases: string[] = [];
    const logs: string[] = [];
    let shipped: ShipResult[] = [];
    const unfinished: string[] = [];
    const services: NightServices = { now: () => now, sleep: (ms) => { waits.push(ms); now += ms; return Promise.resolve(); },
      preflight: () => Promise.resolve(), checkLogins: () => Promise.resolve(), connected: () => Promise.resolve(true),
      progress: () => Promise.resolve(0), log: (_date, message) => { logs.push(message); }, heartbeat: () => Promise.resolve(() => Promise.resolve()),
      async execute(job) {
        phases.push(job.phase);
        if (job.phase === 'ship') shipped = await runShip(cwd, settings.ship, { runner, night: job.shift.date });
        if (job.phase !== 'hunt') return {};
        const journal = await openScoutJournal(settings.stateDir, 'night-phase:demo', job.shift.date);
        try {
          const plan = planCalls(settings.plans, undefined, { now: () => services.now(), sleep: (ms) => services.sleep(ms), deadline: job.shift.deadline,
            connected: () => services.connected(), waitForNetwork: () => Promise.resolve(true), health,
            record: () => Promise.resolve(), raw: () => {}, claimGrace: () => claimDeadlineReview(journal),
            pause: (_state, message) => { logs.push(message); return Promise.resolve(); } });
          settings.hunt.plan = plan.call;
          const queue = await roundQueue(journal, job, () => services.now(), { ...plan, history: [] });
          await runHunt(cwd, settings.hunt, job.limit, runner, (items) => {
            unfinished.push(...items.map(({ error }) => error ?? 'No reason'));
          }, queue);
          return { started: queue.started(), remaining: unfinished.length };
        } finally { journal.close(); }
      } };
    await expect(runNight({ ...settings, target: settings.name }, services)).resolves.toBe('finished');
    expect(waits, logs.join('\n')).toEqual([settings.duration]);
    expect(health).toHaveBeenCalledExactlyOnceWith(settings.hunt.reviewer);
    expect(phases).toEqual(['scout', 'analyst', 'hunt', 'ship', 'reporter']);
    if (healthy) {
      expect(modelCalls).toEqual(['writer', 'reviewer', 'reviewer']);
      expect(logs).toContainEqual(expect.stringContaining('claude-plan sign-in check: passed'));
      expect(unfinished).toEqual([]);
      expect(shipped).toMatchObject([{ survivors: [survivor.key], pr: { number: null }, gate: 'not-run' }]);
      const url = shipped[0]?.pr?.url;
      expect(url && existsSync(fileURLToPath(url))).toBe(true);
    } else {
      expect(modelCalls).toEqual(['writer', 'reviewer']);
      expect(logs).toContainEqual(expect.stringContaining('night deadline reached'));
      expect(unfinished).toEqual(["Reviewer still unavailable at the deadline: Claude Code's sign-in has expired"]);
      expect(shipped).toEqual([]);
    }
  } finally { rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }); }
}, 60_000);

function reply(final_text: string) {
  return JSON.stringify({ outcome: { status: 'completed' }, final_text });
}
