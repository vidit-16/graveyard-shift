import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function pathRedactor(root: string, replacement: string): (text: string) => string {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(root);
  let end = root.length;
  while (end > 0 && (root[end - 1] === '/' || root[end - 1] === '\\')) end--;
  const path = root.slice(0, end);
  if (!path || /^[a-z]:$/i.test(path)) return (text) => text;
  const segments = path.split(windows ? /[\\/]/ : '/');
  const raw = segments.map(escapeRegex).join(windows ? '[\\\\/]' : '/');
  // Keep the previous segment-encoded spelling as well as the URL emitted by Node.
  const encoded = segments.map((part) => /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
  const urls = [`file://${windows && /^[a-z]:/i.test(path) ? '/' : ''}${encoded}`];
  if (windows || path.startsWith('/')) {
    try { urls.push(pathToFileURL(path, { windows }).href); }
    catch (error) {
      // A malformed UNC root can still be redacted as text.
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const uri = [...new Set(urls)].map((url) => escapeRegex(url).replace(/~|%[\da-f]{2}/gi, (escape) => {
    // Node can emit either tilde spelling; hex case must not affect POSIX path case.
    if (escape === '~' || escape.toUpperCase() === '%7E') return '(?:~|%7[eE])';
    return escape.replace(/[a-f]/gi, (hex) => `[${hex.toLowerCase()}${hex.toUpperCase()}]`);
  })).join('|');
  const pattern = new RegExp(`(?<![\\w.\\/\\\\-])(?:${uri}|${raw})(?![\\w.%~-])`, windows ? 'gi' : 'g');
  return (text) => text.replace(pattern, () => replacement);
}

const localRoots = [{ root: tmpdir(), label: '[OS temp]' }, { root: homedir(), label: '[home]' }]
  .sort((a, b) => b.root.length - a.root.length)
  .map(({ root, label }) => pathRedactor(root, label));

export const redactLocalPaths = (text: string) => localRoots.reduce((value, redact) => redact(value), text);
