import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSnapshot } from './snapshot.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }));

const date = '2026-12-20';
const png = Buffer.from('89504e470d0a1a0a01', 'hex');
const pdf = Buffer.from('%PDF-1.4');
let folder: string;
let work: string;
let file: string;
let child: EventEmitter & { pid: number; exitCode: number | null; kill: () => boolean };
let started: () => void;
let printing: () => void;
let mode: 'ready' | 'exit' | 'hang';
let output: { png: Buffer; pdf: Buffer | null };
let calls: { id: number; method: string; params: Record<string, unknown>; sessionId?: string }[];
let pageHeight: number;
let failedCommand: string | undefined;
let kill: ReturnType<typeof vi.spyOn>;
const short = Array.from({ length: 12 }, () => 'short').join('\n');
const original = '<!doctype html><html><head><title>Report</title></head><body>' +
  '<script>fetch("https://example.test/")</script><img src="https://example.test/">' +
  `<main><header>Masthead</header><section><h2>Proof</h2><details><summary>Proof</summary><pre>${short}</pre>` +
  '<details class="receipt" title="More > less"><summary>Long</summary><pre>' +
  Array.from({ length: 13 }, (_, i) => `raw output ${String(i)}`).join('\n') + '</pre></details></details></section>' +
  '<footer><a href="./night.log">Night log</a> <a title="Read > PDF" href=\'../original.html\'><code>Original report</code></a> ' +
  '<a href="file:///local/pr.html">Local PR</a> <a href=#receipt>Run receipt</a> ' +
  '<a href="https://example.test/report">External report</a></footer></main></body></html>';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  constructor(url: string) {
    super();
    expect(url).toBe('ws://127.0.0.1:40123/devtools/browser/abc-123');
    queueMicrotask(() => { this.dispatchEvent(new Event('open')); });
  }
  close() { this.dispatchEvent(new Event('close')); }
  send(data: string) {
    const command = JSON.parse(data) as (typeof calls)[number];
    calls.push(command);
    if (command.method === failedCommand) {
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ id: command.id, error: 'DOM unavailable' }) }));
      return;
    }
    const result = (() => {
      switch (command.method) {
        case 'Target.createTarget': return { targetId: 'tab' };
        case 'Target.attachToTarget': return { sessionId: 'session' };
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'frame' } } };
        case 'Page.getLayoutMetrics': return { cssContentSize: { height: pageHeight } };
        case 'DOM.getDocument': return { root: { nodeId: 1 } };
        case 'DOM.querySelectorAll': return { nodeIds: [2, 3, 4] };
        case 'DOM.getBoxModel': {
          const y = ({ 2: 210, 3: 1234.25, 4: 1400.25 } as Record<number, number>)[Number(command.params.nodeId)];
          return { model: { border: [0, 0, 390, 0, 390, y, 0, y] } };
        }
        case 'Page.captureScreenshot': return { data: output.png.toString('base64') };
        case 'Page.printToPDF': printing(); return output.pdf && { data: output.pdf.toString('base64') };
        default: return {};
      }
    })();
    if (result !== null) this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ id: command.id, result }) }));
  }
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'gs-snapshot-test-'));
  file = join(folder, 'report.html');
  writeFileSync(file, original);
  work = '';
  mode = 'ready';
  child = Object.assign(new EventEmitter(), { pid: 42, exitCode: null as number | null, kill: vi.fn(() => true) });
  started = printing = () => {};
  output = { png, pdf };
  calls = [];
  pageHeight = 1900;
  failedCommand = undefined;
  kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.mocked(execFile).mockReset().mockImplementation((...args) => {
    const done = args.at(-1) as () => void;
    done();
    return child as unknown as ChildProcess;
  });
  vi.mocked(spawn).mockReset().mockImplementation((_exe, _args, options) => {
    work = String(options.cwd);
    if (mode === 'ready') {
      mkdirSync(join(work, 'profile'));
      writeFileSync(join(work, 'profile', 'DevToolsActivePort'), '40123\n/devtools/browser/abc-123\n');
    } else if (mode === 'exit') {
      queueMicrotask(() => { child.exitCode = 1; child.emit('exit', 1); });
    }
    started();
    return child as unknown as ChildProcess;
  });
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const snapshot = () => makeSnapshot(file, date, () => Promise.resolve('fake-browser'));
function expectStopped() {
  if (process.platform === 'win32') expect(execFile).toHaveBeenCalledWith(expect.stringContaining('taskkill.exe'), ['/PID', '42', '/T', '/F'], expect.anything(), expect.anything());
  else expect(kill).toHaveBeenCalledWith(-42, 'SIGKILL');
  expect(work).not.toBe('');
  expect(existsSync(work)).toBe(false);
}

describe('Discord snapshots', () => {
  it('returns a short warning without launching a missing browser', async () => {
    await expect(makeSnapshot(file, date, () => Promise.resolve(undefined))).resolves.toEqual({ attachments: [], warning: 'no browser found' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('isolates the browser and renders a phone copy without changing the published report', async () => {
    vi.stubEnv('GS_DISCORD_WEBHOOK', 'private-webhook');
    vi.stubEnv('GITHUB_TOKEN', 'private-token');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'private-key');
    const result = await snapshot();
    expect(result).toEqual({ attachments: [
      { name: `graveyard-shift-${date}.png`, type: 'image/png', bytes: png },
      { name: `graveyard-shift-${date}.pdf`, type: 'application/pdf', bytes: pdf },
    ] });
    const [, args, options] = vi.mocked(spawn).mock.calls[0] ?? [];
    expect(options).toMatchObject({ windowsHide: true, stdio: 'ignore' });
    expect(JSON.stringify(options?.env)).not.toMatch(/private-|GS_|TOKEN|KEY/i);
    expect(args).toEqual(expect.arrayContaining(['--headless', '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-bypass-list=<-loopback>',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']));
    const params = (method: string) => calls.find((call) => call.method === method)?.params;
    const documentIndex = calls.findIndex(({ method }) => method === 'Page.setDocumentContent');
    expect(calls.slice(0, documentIndex)).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'Network.setBlockedURLs', params: { urls: ['*'] } }),
      expect.objectContaining({ method: 'Emulation.setScriptExecutionDisabled', params: { value: true } }),
    ]));
    const rendering = calls.filter(({ method }) => /^Page\.(setDocumentContent|captureScreenshot|printToPDF)$/.test(method));
    expect(rendering.map(({ method }) => method)).toEqual([
      'Page.setDocumentContent', 'Page.captureScreenshot', 'Page.setDocumentContent', 'Page.printToPDF',
    ]);
    const folded = String(rendering[0]?.params.html);
    const opened = String(rendering[2]?.params.html);
    expect(folded).toContain('<details><summary>Proof');
    expect(folded).toContain('<details class="receipt" title="More > less"><summary>Long');
    expect(opened).toContain('<details open><summary>Proof');
    expect(opened).toContain('<details class="receipt" title="More > less" open><summary>Long');
    for (const html of [folded, opened]) {
      expect(html).toContain("default-src 'none'");
      expect(html).toContain('@page { size: 390px 844px; margin: 12px; background: #f4eee0; }');
      expect(html).toContain('background: var(--paper); print-color-adjust: exact;');
      expect(html).toContain('white-space: pre-wrap; overflow-wrap: anywhere;');
      expect(html).toContain(`<pre>${short}</pre>`);
      expect(html).toContain('Full output is in the report.');
      expect(html).not.toContain('raw output');
      expect(html).toContain('<footer>Night log <code>Original report</code> Local PR ');
      expect(html).toContain('<a href=#receipt>Run receipt</a>');
      expect(html).toContain('<a href="https://example.test/report">External report</a>');
      expect(html).not.toMatch(/night\.log|original\.html|file:\/\/\//);
    }
    const query = params('DOM.querySelectorAll');
    expect(query?.nodeId).toBe(1);
    expect(query?.selector).toContain('body > main) > :is(header, section');
    expect(String(query?.selector)).not.toMatch(/\bh[1-6]\b/);
    expect(calls.filter(({ method }) => method === 'DOM.getBoxModel').map(({ params }) => params.nodeId)).toEqual([2, 3, 4]);
    expect(calls.some(({ method }) => method === 'Runtime.evaluate')).toBe(false);
    expect(params('Emulation.setDeviceMetricsOverride')).toMatchObject({ width: 390, deviceScaleFactor: 2 });
    expect(params('Page.captureScreenshot')).toMatchObject({ clip: { width: 390, height: 1235 } });
    expect(params('Page.printToPDF')).toMatchObject({ printBackground: true, preferCSSPageSize: true });
    expect(readFileSync(file, 'utf8')).toBe(original);
    expectStopped();
  });

  it('keeps the full picture when the report already fits', async () => {
    pageHeight = 975.5;
    await snapshot();
    expect(calls.some(({ method }) => method.startsWith('DOM.'))).toBe(false);
    expect(calls.find(({ method }) => method === 'Page.captureScreenshot')?.params).toMatchObject({ clip: { height: 976 } });
  });

  it.each(['DOM.getDocument', 'DOM.querySelectorAll', 'DOM.getBoxModel'])('falls back to 1400 px if %s fails', async (method) => {
    failedCommand = method;
    expect((await snapshot()).attachments).toHaveLength(2);
    expect(calls.find(({ method }) => method === 'Page.captureScreenshot')?.params).toMatchObject({ clip: { height: 1400 } });
  });

  it('also bounds browser discovery', async () => {
    vi.useFakeTimers();
    const result = makeSnapshot(file, date, () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(45_000);
    await expect(result).resolves.toEqual({ attachments: [], warning: 'browser timed out' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('cleans up if the browser exits before DevTools starts', async () => {
    mode = 'exit';
    await expect(snapshot()).resolves.toEqual({ attachments: [], warning: 'browser failed' });
    expectStopped();
  });

  it.each(['startup', 'PDF'])('kills a browser hanging during %s at the single deadline', async (stage) => {
    mode = stage === 'startup' ? 'hang' : 'ready';
    output.pdf = null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hanging = new Promise<void>((resolve) => {
      if (stage === 'startup') started = resolve;
      else printing = resolve;
    });
    const result = snapshot();
    await hanging;
    await vi.advanceTimersByTimeAsync(44_999);
    expect(existsSync(work)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ attachments: [], warning: 'browser timed out' });
    expectStopped();
  });

  it('keeps the good file if the other has a bad signature', async () => {
    output.png = Buffer.from('not a png');
    await expect(snapshot()).resolves.toMatchObject({ attachments: [{ bytes: pdf }], warning: 'incomplete browser output' });
  });

  it('keeps one file when both together exceed 8 MB', async () => {
    output.png = Buffer.concat([png, Buffer.alloc(4_000_000)]);
    output.pdf = Buffer.concat([pdf, Buffer.alloc(4_000_000)]);
    const result = await snapshot();
    expect(result.attachments.map(({ type }) => type)).toEqual(['image/png']);
    expect(result.warning).toBe('files exceed 8 MB');
  });

  it('keeps a good PDF when the PNG alone exceeds 8 MB', async () => {
    output.png = Buffer.concat([png, Buffer.alloc(8_000_000)]);
    await expect(snapshot()).resolves.toMatchObject({ attachments: [{ bytes: pdf }], warning: 'files exceed 8 MB' });
  });
});
