import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const width = 390;
const maxHeight = 1400;
const minCropHeight = 700;
const maxBytes = 8_000_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pdfSignature = Buffer.from('%PDF-');
const phoneDimensions = { width, height: 844, deviceScaleFactor: 2, mobile: false };
// A3 in CSS pixels at 96 dpi, independent of the screenshot's viewport and scale.
const pdfDimensions = { width: 1123, height: 1587, deviceScaleFactor: 1, mobile: false };

export type Attachment = { name: string; type: string; bytes: Buffer };
export type Snapshot = { attachments: Attachment[]; warning?: string };

async function findBrowser(signal: AbortSignal): Promise<string | undefined> {
  const windows = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe',
    'Chromium/Application/chrome.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe'];
  const mac = ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser'];
  const unix = ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable', 'chromium', 'chromium-browser', 'brave-browser', 'brave'];
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe'] : [...unix, ...mac];
  const usual = process.platform === 'win32'
    ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].flatMap((root) => root ? windows.map((file) => join(root, file)) : [])
    : process.platform === 'darwin'
      ? ['/Applications', ...(process.env.HOME ? [join(process.env.HOME, 'Applications')] : [])].flatMap((root) => mac.map((app) => join(root, `${app}.app`, 'Contents', 'MacOS', app)))
      : [...['/usr/bin', '/usr/local/bin', '/snap/bin'].flatMap((root) => unix.map((name) => join(root, name))), '/opt/google/chrome/chrome'];
  const path = (process.env.PATH ?? '').split(delimiter).map((root) => root.replace(/^"|"$/g, ''));
  for (const file of [...usual, ...path.filter(isAbsolute).flatMap((root) => names.map((name) => join(root, name)))]) {
    signal.throwIfAborted();
    if (!isAbsolute(file)) continue;
    try { await access(file, constants.X_OK); return file; }
    catch { /* Try the next installed browser. */ }
  }
}

function startBrowser(executable: string, folder: string) {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const windows = process.platform === 'win32';
  const env = windows ? { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: folder, TMP: folder }
    : { HOME: folder, TMPDIR: folder, XDG_CONFIG_HOME: folder, XDG_CACHE_HOME: folder, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  return spawn(executable, [
    '--headless', `--user-data-dir=${join(folder, 'profile')}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-quic', '--dns-prefetch-disable',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://blocked.invalid:9', '--proxy-bypass-list=<-loopback>',
    'about:blank',
  ], { env, cwd: folder, windowsHide: true, stdio: 'ignore', detached: !windows });
}

async function stopBrowser(child: ReturnType<typeof startBrowser>) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>((resolve) => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 2000, env: {} }, () => { resolve(); });
    });
    if (child.exitCode === null) child.kill('SIGKILL');
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { /* The process group is already gone. */ }
  }
}

function attribute(tag: string, name: string): string | undefined {
  const spaces = /\s+/g;
  const assignment = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;
  while (spaces.exec(tag)) {
    assignment.lastIndex = spaces.lastIndex;
    const match = assignment.exec(tag);
    if (!match) continue;
    const [, key, double, single, bare] = match;
    if (key?.toLowerCase() === name) return double ?? single ?? bare ?? '';
    spaces.lastIndex = assignment.lastIndex;
  }
}

const snapshotStyle = `
html { text-size-adjust: none; }
pre, code, .assertion-line code, .assertion-piece span { white-space: pre-wrap; overflow-wrap: anywhere; }
pre, .assertion-line { overflow: visible; }
`;

const paper = '#f4eee0';
const pdfStyle = `
@page { size: A3 portrait; margin: 8mm; background: ${paper}; }
@media print {
  :root { --paper:${paper}; --ink:#1b1714; --soft:#5a5148; --red:#8b1a1a; --hair:#1b171455;
    background: var(--paper); print-color-adjust: exact; }
  main { max-width: none; padding: 0; }
  .masthead { font-size: 4.75rem; }
  .front { font-size: .875rem; line-height: 1.2; }
  /* Keep the laptop's front-page grid even if the print viewport hits a screen breakpoint. */
  .front:has(> .desk):has(> .deaths) {
    display: grid;
    grid-template-columns: minmax(0,19fr) minmax(0,59fr) minmax(0,22fr);
    grid-template-rows: auto 1fr;
    grid-template-areas: 'numbers story desk' 'numbers deaths desk';
    row-gap: 0;
  }
  .front .story { columns: 2; text-align: justify; }
  .front .numbers { display: block; }
  .front .lead, .front .deaths, .front .desk { border-inline-start: 1px solid var(--hair); }
  .front .lead, .front .deaths { padding-inline: 1rem; }
  .front .desk { padding-inline-start: 1rem; }
  .front .figures { padding-inline-end: 1rem; }
  .front h1 { font-size: 3.5rem; }
  .front :is(code, dt, .glossary, .next, .action-notes small) { font-size: inherit; }
  .deaths .notices { grid-template-columns: repeat(3,minmax(0,1fr)); gap: .4rem; }
  .deaths .notice { font-size: .8125rem; }
  .deaths .notice h3 { font-size: 1rem; }
  .deaths .notice .proof { font-size: inherit; }

  /* Everything after the front page is set small, to use less paper. */
  .front ~ * { font-size: .8125rem; line-height: 1.3; }
  .front ~ * :is(code, pre, .proof, .next) { font-size: inherit; }
  .front ~ * h3 { font-size: 1rem; }
  .front ~ section > details > ul, .front ~ section > details > details > ul, .front ~ section .scorecard td ul {
    columns: 2; column-gap: 1.75rem; }
  /* The PDF opens the extra notices and proofs, so they get the full width after the front page. */
  .front ~ .more-deaths .notices { grid-template-columns: repeat(6,minmax(0,1fr)); gap: .4rem; }
  .front ~ .more-deaths > details > ul { columns: 4; }
  /* So do the opened details from the right column, which would leave a hole in the centre. */
  .front ~ .more-desk > details > ul { columns: 3; }
  .front ~ .more-desk small { font-size: inherit; }
  .front ~ .more-desk details + h3 { margin-top: .6rem; }

  h1, h2, h3, summary, section > h2 + p { break-after: avoid; }
  p { orphans: 2; widows: 2; }
  tr, pre, .notice, .bug-briefs article, .front ~ section details > ul > li, #receipt-list > details:last-child, footer { break-inside: avoid; }
  /* A row holding a long list may continue on the next page instead of leaving a gap. */
  tr:has(li) { break-inside: auto; }
  /* An action holding a long list may continue in the next column. */
  .front ~ .more-desk li:has(li) { break-inside: auto; }
  /* The end of the last section moves to the next page with the footer. */
  footer { break-before: avoid; }
  .bug-briefs { grid-template-columns: repeat(4,minmax(0,1fr)); }
  .test-tables { grid-template-columns: repeat(auto-fit,minmax(min(100%,18rem),1fr)); }
  .test-tables table { table-layout: fixed; }
  .test-tables th:last-child, .test-tables td:last-child { width: 28%; }
  .demo .test-tables th:last-child, .demo .test-tables td:last-child { width: 50%; }
  .test-tables .numbered-pr { white-space: normal; }
  th, td, .notice-source, .notice-piece { overflow-wrap: anywhere; }
}
`;

const voidTag = /^(?:br|col|hr|img|input|link|meta|wbr)$/i;

const tags = /<(\/?)([a-z][a-z\d]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;

// "Needs you: action details" or "What went wrong: more", from the report's own heading and summary.
function deskHeading(before: string, details: string): string {
  const section = [...before.matchAll(/<h2(?:\s[^>]*)?>([\s\S]*?)<\/h2\s*>/gi)].at(-1)?.[1]?.replace(tags, '').trim();
  const summary = (/<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>/i.exec(details)?.[1] ?? '').replace(tags, '').trim().replace(/^and \d+ /, '');
  return section && summary ? `<h3>${section}: ${summary.charAt(0).toLowerCase()}${summary.slice(1)}</h3>` : '';
}

// Moves the opened details out of the narrow front-page columns into full-width sections after
// the front page: first the notices, proofs and "What's next" line, then the desk's details.
function fitFrontPage(html: string): string {
  const open: string[] = []; // Elements from .front down to the current tag.
  let column: 'deaths' | 'desk' | undefined;
  let part = 0; // Where the current section of the column starts.
  let start: number | undefined;
  let depth = 0;
  let kept = '';
  let deaths = '';
  let desk = '';
  let copied = 0;
  for (const { 0: tag, 1: slash, 2: name = '', index } of html.matchAll(tags)) {
    if (voidTag.test(name)) continue;
    if (!slash) {
      const has = (value: string) => attribute(tag, 'class')?.split(/\s+/).includes(value) ?? false;
      if (!open.length && !has('front')) continue;
      if (open.length === 1) column = has('deaths') ? 'deaths' : has('desk') ? 'desk' : undefined;
      if (open.length === 2) part = index;
      const details = name.toLowerCase() === 'details';
      const moves = column === 'desk' ? open.length >= 2 && details
        : column === 'deaths' && open.length === 2 && (details || (deaths && has('next')));
      if (start === undefined && moves) {
        start = index;
        depth = open.length;
      }
      open.push(name.toLowerCase());
    } else if (open.length) {
      // Leave a page with unexpected nesting as it is, rather than risk losing text.
      if (open.pop() !== name.toLowerCase()) return html;
      const end = index + tag.length;
      if (start !== undefined && open.length === depth) {
        const block = html.slice(start, end);
        kept += html.slice(copied, start);
        if (column === 'desk') desk += deskHeading(html.slice(part, start), block) + block;
        else deaths += block;
        copied = end;
        start = undefined;
      }
      if (!open.length) {
        const section = (name: string, content: string) => content && `\n<section class="${name}">${content}</section>`;
        return kept + html.slice(copied, end) + section('more-deaths', deaths) + section('more-desk', desk) + html.slice(end);
      }
    }
  }
  return html;
}

function snapshotCopies(html: string) {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`;
  // Report links are emitted as ordinary HTML anchors with escaped attributes.
  const copy = html.replace(/(<a(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>)([\s\S]*?)<\/a\s*>/gi,
    (link: string, tag: string, label: string) => {
      const href = attribute(tag, 'href');
      return href === undefined || /^(?:#|https?:\/\/)/i.test(href.trim()) ? link : label;
    })
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (block: string, output: string) =>
      output.replace(/(?:\r\n?|\n)$/, '').split(/\r\n?|\n/).length > 12 ? '<p>Full output is in the report.</p>' : block);
  const document = `<!doctype html>${copy.replace(/^\s*<!doctype html>/i, '')}`;
  const protectedCopy = /<head(?:\s[^>]*)?>/i.test(document)
    ? document.replace(/<head(?:\s[^>]*)?>/i, (head) => head + policy)
    : document.replace('<!doctype html>', `<!doctype html>${policy}`);
  const styled = (extra = '') => {
    const style = `<style>${snapshotStyle}${extra}</style>`;
    return /<\/head>/i.test(protectedCopy) ? protectedCopy.replace(/<\/head>/i, `${style}</head>`) : protectedCopy + style;
  };
  const pdf = fitFrontPage(styled(pdfStyle)).replace(/<details(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, (tag) =>
    attribute(tag, 'open') === undefined ? tag.replace(/>$/, ' open>') : tag);
  return { phone: styled(), pdf };
}

async function endpoint(folder: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const value = await readFile(join(folder, 'profile', 'DevToolsActivePort'), { encoding: 'utf8', signal }).catch(() => '');
    const [port, path] = value.split(/\r?\n/);
    if (port && /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535 && path && /^\/devtools\/browser\/[\da-f-]+$/i.test(path)) {
      return `ws://127.0.0.1:${port}${path}`;
    }
    await pause(40, undefined, { signal });
  }
}

type Result = {
  targetId?: string; sessionId?: string; frameTree?: { frame: { id: string } }; cssContentSize?: { height: number }; data?: string;
  root?: { nodeId: number }; nodeIds?: number[]; model?: { border: number[] };
};
type Reply = { id?: number; result?: Result; error?: unknown };

function devTools(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = new WebSocket(url);
  const pending = new Map<number, { resolve: (result: Result) => void; reject: (error: Error) => void }>();
  let next = 0;
  let rejectOpen: (error: Error) => void;
  const open = new Promise<void>((resolve, reject) => {
    rejectOpen = reject;
    socket.addEventListener('open', () => { resolve(); }, { once: true });
  });
  const lost = () => {
    const error = new Error('Browser disconnected');
    rejectOpen(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  socket.addEventListener('error', lost);
  socket.addEventListener('close', lost);
  signal.addEventListener('abort', lost, { once: true });
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    let reply: Reply | null;
    try { reply = JSON.parse(event.data) as Reply | null; }
    catch { lost(); return; }
    if (reply?.id === undefined) return;
    const request = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.error !== undefined) request?.reject(new Error('Browser command failed'));
    else request?.resolve(reply.result ?? {});
  });
  return {
    open,
    close() {
      signal.removeEventListener('abort', lost);
      socket.close();
    },
    async send(method: string, params: object = {}, sessionId?: string) {
      signal.throwIfAborted();
      if (socket.readyState !== WebSocket.OPEN) throw new Error('Browser disconnected');
      const id = ++next;
      return new Promise<Result>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try { socket.send(JSON.stringify({ id, method, params, sessionId })); }
        catch { pending.delete(id); reject(new Error('Browser command failed')); }
      });
    },
  };
}

async function screenshotHeight(send: (method: string, params?: object) => Promise<Result>) {
  const { cssContentSize } = await send('Page.getLayoutMetrics');
  const height = Math.ceil(cssContentSize?.height ?? 0);
  if (height <= maxHeight) return height;
  try {
    const { root } = await send('DOM.getDocument');
    if (!root) return maxHeight;
    const query = (selector: string) => send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
    const { nodeIds } = await query('main > *, main > .front > *, main > .front > .desk > section');
    if (!nodeIds?.length) return maxHeight;
    const { nodeIds: containerIds } = await query('main > .front:has(> *), main > .front > .desk:has(> section)');
    if (!containerIds) return maxHeight;
    const containers = new Set(containerIds);
    const blocks: { top: number; bottom: number; leaf: boolean }[] = [];
    for (const nodeId of nodeIds) {
      const { model } = await send('DOM.getBoxModel', { nodeId });
      const border = model?.border;
      if (border?.length !== 8 || !border.every(Number.isFinite)) return maxHeight;
      const ys = border.filter((_coordinate, index) => index % 2 === 1);
      blocks.push({ top: Math.min(...ys), bottom: Math.max(...ys), leaf: !containers.has(nodeId) });
    }
    // Containers contribute bottoms, but only leaf blocks can rule out a cut.
    const cutsLeaf = (y: number) => blocks.some(({ top, bottom, leaf }) => leaf && top < y && y < bottom);
    let last = 0;
    for (const { bottom } of blocks) {
      const cut = Math.ceil(bottom);
      if (cut > last && cut <= maxHeight && !cutsLeaf(bottom) && !cutsLeaf(cut)) last = cut;
    }
    return last >= minCropHeight ? last : maxHeight;
  } catch { return maxHeight; }
}

async function capture(url: string, copies: ReturnType<typeof snapshotCopies>, date: string, signal: AbortSignal): Promise<Snapshot> {
  const tools = devTools(url, signal);
  try {
    await tools.open;
    const { targetId } = await tools.send('Target.createTarget', { url: 'about:blank' });
    if (!targetId) throw new Error('Missing browser tab');
    const { sessionId } = await tools.send('Target.attachToTarget', { targetId, flatten: true });
    if (!sessionId) throw new Error('Missing browser session');
    const send = (method: string, params?: object) => tools.send(method, params, sessionId);
    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['*'] });
    await send('Emulation.setScriptExecutionDisabled', { value: true });
    await send('Emulation.setDeviceMetricsOverride', phoneDimensions);
    await send('Emulation.setScrollbarsHidden', { hidden: true });
    const { frameTree } = await send('Page.getFrameTree');
    if (!frameTree?.frame.id) throw new Error('Missing report frame');
    const frameId = frameTree.frame.id;
    await send('Page.setDocumentContent', { frameId, html: copies.phone });

    const attachments: Attachment[] = [];
    let used = 0;
    const tooLarge: string[] = [];
    const save = (ext: string, type: string, signature: Buffer, data: string | undefined) => {
      if (!data) return;
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length <= signature.length || !bytes.subarray(0, signature.length).equals(signature)) return;
      if (used + bytes.length > maxBytes) { tooLarge.push(ext); return; }
      used += bytes.length;
      attachments.push({ name: `graveyard-shift-${date}.${ext}`, type, bytes });
    };
    try {
      const height = await screenshotHeight(send);
      if (height > 0) {
        const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
        save('png', 'image/png', pngSignature, data);
      }
    } catch { /* The PDF may still work. */ }
    try {
      await send('Emulation.setDeviceMetricsOverride', pdfDimensions);
      await send('Emulation.setEmulatedMedia', { media: 'print' });
      await send('Page.setDocumentContent', { frameId, html: copies.pdf });
      const { data } = await send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false });
      save('pdf', 'application/pdf', pdfSignature, data);
    } catch { /* Keep a good PNG. */ }
    return { attachments, ...(attachments.length === 2 ? {} : { warning: tooLarge.length ? 'files exceed 8 MB' : 'incomplete browser output' }) };
  } finally { tools.close(); }
}

export async function makeSnapshot(reportFile: string, date: string, browser = findBrowser): Promise<Snapshot> {
  const deadline = new AbortController();
  const timer = setTimeout(() => { deadline.abort(); }, 45_000);
  const failed = new AbortController();
  const signal = AbortSignal.any([deadline.signal, failed.signal]);
  const expired = new Promise<never>((_resolve, reject) => {
    deadline.signal.addEventListener('abort', () => { reject(new Error('Browser timed out')); }, { once: true });
  });
  let folder: string | undefined;
  let child: ReturnType<typeof startBrowser> | undefined;
  let result: Snapshot;
  try {
    const executable = await Promise.race([browser(signal), expired]);
    signal.throwIfAborted();
    if (!executable) return { attachments: [], warning: 'no browser found' };
    folder = await mkdtemp(join(tmpdir(), 'gs-discord-'));
    const copies = snapshotCopies(await readFile(reportFile, { encoding: 'utf8', signal }));
    signal.throwIfAborted();
    child = startBrowser(executable, folder);
    child.once('error', () => { failed.abort(); });
    child.once('exit', () => { failed.abort(); });
    result = await capture(await endpoint(folder, signal), copies, date, signal);
  } catch {
    result = { attachments: [], warning: 'browser failed' };
  } finally {
    clearTimeout(timer);
    try { if (child) await stopBrowser(child); }
    catch { /* Cleanup must not prevent the text notification. */ }
    try { if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
    catch { /* Cleanup must not prevent the text notification. */ }
  }
  return deadline.signal.aborted ? { attachments: [], warning: 'browser timed out' } : result;
}
