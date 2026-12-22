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
const dimensions = { width, height: 844, deviceScaleFactor: 2, mobile: false };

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

function phoneCopies(html: string) {
  const paper = '#f4eee0';
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`;
  const style = `<style>
@page { size: 390px 844px; margin: 12px; background: ${paper}; }
html { text-size-adjust: none; }
pre, code, .assertion-line code, .assertion-piece span { white-space: pre-wrap; overflow-wrap: anywhere; }
pre, .assertion-line { overflow: visible; }
@media print {
  :root { --paper:${paper}; --ink:#1b1714; --soft:#5a5148; --red:#8b1a1a; --hair:#1b171455;
    background: var(--paper); print-color-adjust: exact; }
  main { width: auto; max-width: none; padding: 0; }
  .front, .numbers, .notices, .test-tables, .bug-briefs { display: block; }
  .front > * + *, .notice + .notice, .bug-briefs article + article { margin-top: .75rem; }
  .story { columns: 1; text-align: left; }
  .desk, .lead, .deaths, .figures { padding-inline: 0; border-inline: 0; }
  .test-tables table { table-layout: fixed; }
  .test-tables th:last-child, .test-tables td:last-child { width: 4em; }
  .test-tables .numbered-pr { white-space: normal; }
  .notice, .bug-briefs article, tr { break-inside: auto; }
}
</style>`;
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
  const folded = /<\/head>/i.test(protectedCopy) ? protectedCopy.replace(/<\/head>/i, `${style}</head>`) : protectedCopy + style;
  const opened = folded.replace(/<details(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, (tag) =>
    attribute(tag, 'open') === undefined ? tag.replace(/>$/, ' open>') : tag);
  return { folded, opened };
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

async function capture(url: string, copies: ReturnType<typeof phoneCopies>, date: string, signal: AbortSignal): Promise<Snapshot> {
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
    await send('Emulation.setDeviceMetricsOverride', dimensions);
    await send('Emulation.setScrollbarsHidden', { hidden: true });
    const { frameTree } = await send('Page.getFrameTree');
    if (!frameTree?.frame.id) throw new Error('Missing report frame');
    const frameId = frameTree.frame.id;
    await send('Page.setDocumentContent', { frameId, html: copies.folded });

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
      await send('Page.setDocumentContent', { frameId, html: copies.opened });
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
    const copies = phoneCopies(await readFile(reportFile, { encoding: 'utf8', signal }));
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
