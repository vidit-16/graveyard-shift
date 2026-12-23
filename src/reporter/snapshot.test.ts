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
let boxes: [id: number, top: number, bottom: number][];
let containers: number[];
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
        case 'DOM.querySelectorAll': return { nodeIds: String(command.params.selector).includes(':has(') ? containers : boxes.map(([id]) => id) };
        case 'DOM.getBoxModel': {
          const box = boxes.find(([id]) => id === command.params.nodeId);
          if (!box) return {};
          const [, top, bottom] = box;
          return { model: { border: [0, top, 390, top, 390, bottom, 0, bottom] } };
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
  boxes = [[2, 0, 210], [3, 230, 1234.25], [4, 1250, 1400.25]];
  containers = [];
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

  it('isolates the browser and renders separate phone and A3 copies without changing the published report', async () => {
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
    const documentIndex = calls.findIndex(({ method }) => method === 'Page.setDocumentContent');
    expect(calls.slice(0, documentIndex)).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'Network.setBlockedURLs', params: { urls: ['*'] } }),
      expect.objectContaining({ method: 'Emulation.setScriptExecutionDisabled', params: { value: true } }),
    ]));
    const metricsIndex = calls.findIndex(({ method }) => method === 'Emulation.setDeviceMetricsOverride');
    expect(metricsIndex + 1).toBeLessThan(documentIndex);
    expect(calls[metricsIndex + 1]).toMatchObject({ method: 'Emulation.setScrollbarsHidden', params: { hidden: true } });
    const rendering = calls.filter(({ method }) => /^(?:Page\.(setDocumentContent|captureScreenshot|printToPDF)|Emulation\.(setDeviceMetricsOverride|setEmulatedMedia))$/.test(method));
    expect(rendering).toMatchObject([
      { method: 'Emulation.setDeviceMetricsOverride', params: { width: 390, height: 844, deviceScaleFactor: 2, mobile: false } },
      { method: 'Page.setDocumentContent' },
      { method: 'Page.captureScreenshot', params: { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 390, height: 1235, scale: 1 } } },
      { method: 'Emulation.setDeviceMetricsOverride', params: { width: 1123, height: 1587, deviceScaleFactor: 1, mobile: false } },
      { method: 'Emulation.setEmulatedMedia', params: { media: 'print' } },
      { method: 'Page.setDocumentContent' },
      { method: 'Page.printToPDF', params: { printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false } },
    ]);
    const folded = String(rendering[1]?.params.html);
    const opened = String(rendering[5]?.params.html);
    expect(folded).not.toContain('@page');
    expect(opened).toContain('@page { size: A3 portrait; margin: 8mm; background: #f4eee0; }');
    expect(opened).toContain('background: var(--paper); print-color-adjust: exact;');
    expect(opened).toContain("grid-template-areas: 'numbers story desk' 'numbers deaths desk';");
    expect(folded).toContain('<details><summary>Proof');
    expect(folded).toContain('<details class="receipt" title="More > less"><summary>Long');
    expect(opened).toContain('<details open><summary>Proof');
    expect(opened).toContain('<details class="receipt" title="More > less" open><summary>Long');
    for (const html of [folded, opened]) {
      expect(html).toContain("default-src 'none'");
      expect(html).toContain('white-space: pre-wrap; overflow-wrap: anywhere;');
      expect(html).toContain(`<pre>${short}</pre>`);
      expect(html).toContain('Full output is in the report.');
      expect(html).not.toContain('raw output');
      expect(html).toContain('<footer>Night log <code>Original report</code> Local PR ');
      expect(html).toContain('<a href=#receipt>Run receipt</a>');
      expect(html).toContain('<a href="https://example.test/report">External report</a>');
      expect(html).not.toMatch(/night\.log|original\.html|file:\/\/\//);
    }
    expect(calls.filter(({ method }) => method === 'DOM.querySelectorAll').map(({ params }) => params)).toEqual([
      { nodeId: 1, selector: 'main > *, main > .front > *, main > .front > .desk > section' },
      { nodeId: 1, selector: 'main > .front:has(> *), main > .front > .desk:has(> section)' },
    ]);
    expect(calls.filter(({ method }) => method === 'DOM.getBoxModel').map(({ params }) => params.nodeId)).toEqual([2, 3, 4]);
    expect(calls.some(({ method }) => method === 'Runtime.evaluate')).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expectStopped();
  });

  const copiesOf = async (html: string) => {
    writeFileSync(file, html);
    expect((await snapshot()).attachments).toHaveLength(2);
    expect(readFileSync(file, 'utf8')).toBe(html);
    const [phone = '', printed = ''] = calls.filter(({ method }) => method === 'Page.setDocumentContent').map(({ params }) => String(params.html));
    return { phone, printed };
  };
  const withoutDeskHeadings = (html: string) => html.replace(/<section class="more-desk">[\s\S]*?<\/section>/, (section) => section.replace(/<h3>.*?<\/h3>/g, ''));
  const words = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean).sort();

  it('moves the extra notices, the proofs, the next line and then the desk details to full-width sections in the PDF only', async () => {
    const first = '<section class="deaths"><h2>Deaths</h2><div class="notices"><article class="notice">First<br>notice</article></div>';
    const extra = '<summary>and 1 more</summary><div class="notices"><article class="notice" title="a > b">Second<wbr></article></div></details>';
    const proof = '<summary>Proof for every notice</summary><ul><li>Proof one</li><li>Proof two</li></ul></details>';
    const next = '<p class="next">What\'s next</p>';
    const needs = '<aside class="needs"><h2>Needs you</h2><ol><li>Review 9 PRs</li></ol>';
    const nested = '<summary>and 1 more PRs</summary><ul><li><a href="https://example.test/9">#9</a></li></ul></details></li></ul></details>';
    const actions = '<summary>Action details</summary><ul><li><a href="#new-tests">Tests</a>';
    const wrong = '<section><h2>What <em>went</em> wrong</h2><ul><li>Stopped</li></ul>';
    const failures = '<summary>and 12 more</summary><ul><li>Paused</li></ul></details>';
    const later = '\n<section id="new-tests">Later</section></main>';
    const front = `<div class="front"><div class="desk">${needs}<details class="action-notes">${actions}<details>${nested}</aside>${wrong}<details>${failures}</section></div>${first}<details>${extra}<details>${proof}${next}</section></div>`;
    const { phone, printed } = await copiesOf(`<head></head><main>${front}${later}`);
    expect(printed).toContain(`<div class="front"><div class="desk">${needs}</aside>${wrong}</section></div>${first}</section></div>` +
      `\n<section class="more-deaths"><details open>${extra}<details open>${proof}${next}</section>` +
      `\n<section class="more-desk"><h3>Needs you: action details</h3><details class="action-notes" open>${actions}<details open>${nested}` +
      `<h3>What went wrong: more</h3><details open>${failures}</section>${later}`);
    expect(printed).toContain('.front ~ .more-desk > details > ul { columns: 3; }');
    expect(phone).toContain(`<main>${front}${later}`);
    expect(phone).not.toMatch(/more-deaths|more-desk/);
    expect(words(withoutDeskHeadings(printed))).toEqual(words(phone));
  });

  it('puts the desk details directly after a front page without deaths, under that report\'s own heading', async () => {
    const details = '<summary>and 3 more</summary><ul><li>Kept</li></ul></details>';
    const { printed } = await copiesOf(`<head></head><main><div class="front"><div class="desk"><section><h2>Trouble &amp; strife</h2><details>${details}</section></div></div><footer>End</footer></main>`);
    expect(printed).toContain('<section><h2>Trouble &amp; strife</h2></section></div></div>' +
      `\n<section class="more-desk"><h3>Trouble &amp; strife: more</h3><details open>${details}</section><footer>End</footer></main>`);
    expect(printed).not.toContain('<section class="more-deaths">');
  });

  it.each([
    ['a next line but no extra notices', '<section class="deaths"><div class="notices"><article class="notice">Only</article></div><p class="next">Next</p></section>'],
    ['a desk without details', '<div class="desk"><aside class="needs"><h2>Needs you</h2><ol><li>Review 1 PR</li></ol></aside></div>'],
    ['unexpected nesting', '<section class="deaths"><details open><p>Kept</details></section>'],
    ['unexpected nesting in the desk', '<div class="desk"><section><h2>Desk</h2><details open><p>Kept</details></section></div>'],
  ])('adds no section to the PDF for %s', async (_name, content) => {
    const main = `<main><div class="front">${content}</div><footer>End</footer></main>`;
    const { printed } = await copiesOf(`<head></head>${main}`);
    expect(printed).toContain(main);
    expect(printed).not.toMatch(/<section class="more-(?:deaths|desk)">/);
  });

  it('keeps every word of the official night in the PDF copy', async () => {
    const { phone, printed } = await copiesOf(readFileSync(new URL('../../site/official/report-2026-12-21-newspaper.html', import.meta.url), 'utf8'));
    const [front = '', after = ''] = printed.split('<section class="more-deaths">');
    expect(front.split('<div class="front">')[1]).not.toContain('<details');
    expect(front.match(/<article class="notice">/g)).toHaveLength(3);
    const section = after.split('</section>')[0] ?? '';
    expect(section.match(/<article class="notice">/g)).toHaveLength(16);
    expect(section).toMatch(/^<details open><summary>and 16 more<\/summary>[\s\S]*<details open><summary>Proof for every notice<\/summary>[\s\S]*<p class="next">/);
    expect(after).toContain('</section>\n<section class="more-desk"><h3>Needs you: action details</h3><details class="action-notes" open>');
    const desk = after.split('<section class="more-desk">')[1]?.split('</section>')[0] ?? '';
    expect([...desk.matchAll(/<h3>(.*?)<\/h3>/g)].map((match) => match[1])).toEqual(['Needs you: action details', 'What went wrong: more']);
    const links = (html: string) => html.match(/<a\s[^>]*>/g)?.sort();
    expect(links(printed)).toEqual(links(phone));
    expect(words(withoutDeskHeadings(printed))).toEqual(words(phone));
  });

  it('handles long attribute whitespace without changing which links and details are kept', async () => {
    const gap = ' \t'.repeat(40_000);
    const kept = `<a title="href='local' >" ${gap}HREF ${gap}= ${gap}#receipt>External</a>`;
    const local = `<a ${gap}href='../night.log'>Local</a>`;
    const open = `<details ${gap}OPEN ${gap}>Already open</details>`;
    const closed = `<details ${gap}>Initially closed</details>`;
    writeFileSync(file, `<head></head>${kept}${local}${open}${closed}`);

    expect((await snapshot()).attachments).toHaveLength(2);
    const copies = calls.filter(({ method }) => method === 'Page.setDocumentContent').map(({ params }) => String(params.html));
    expect(copies[0]).toContain(`${kept}Local${open}${closed}`);
    expect(copies[1]).toContain(`${kept}Local${open}<details ${gap} open>Initially closed</details>`);
    expect(copies[1]).not.toContain('../night.log');
  });

  it.each([
    { figuresTop: 1310, height: 1290 },
    { figuresTop: 1200, height: 830 },
  ])('crops the phone layout at $height px with figures starting at $figuresTop px', async ({ figuresTop, height }) => {
    pageHeight = 4000;
    boxes = [
      [2, 0, 130], // Title and edition
      [3, 146, 3800], // Front
      [4, figuresTop, 2150], // Figures
      [5, 575, 1290], // Desk
      [6, 575, 830], // Needs you
      [7, 850, 1290], // What went wrong
      [8, 146, 560], // Lead, visually first despite its position in the list
    ];
    containers = [3, 5];
    await snapshot();
    expect(calls.find(({ method }) => method === 'Page.captureScreenshot')?.params).toMatchObject({ clip: { height } });
  });

  it.each([
    { bottom: 699, height: 1400 },
    { bottom: 700, height: 700 },
  ])('clips at $height px when the last block that fits ends at $bottom px', async ({ bottom, height }) => {
    boxes = [[2, 0, bottom], [3, 720, 1700]];
    await snapshot();
    expect(calls.find(({ method }) => method === 'Page.captureScreenshot')?.params).toMatchObject({ clip: { height } });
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

  it.each(['Emulation.setEmulatedMedia', 'Page.printToPDF'])('keeps the PNG when %s fails during PDF capture', async (method) => {
    failedCommand = method;
    await expect(snapshot()).resolves.toEqual({
      attachments: [{ name: `graveyard-shift-${date}.png`, type: 'image/png', bytes: png }],
      warning: 'incomplete browser output',
    });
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
