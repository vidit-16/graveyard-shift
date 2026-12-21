import { homedir, tmpdir } from 'node:os';

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function pathRedactor(root: string, replacement: string): (text: string) => string {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(root);
  const path = root.replace(/[\\/]+$/, '');
  if (!path || /^[a-z]:$/i.test(path)) return (text) => text;
  const segments = path.split(windows ? /[\\/]/ : '/');
  const raw = segments.map(escapeRegex).join(windows ? '[\\\\/]' : '/');
  // File URLs may percent-encode spaces and other characters in a local directory name.
  const encoded = segments.map((part) => escapeRegex(/^[a-z]:$/i.test(part) ? part : encodeURIComponent(part))).join('/');
  const uri = `file://${windows && /^[a-z]:/i.test(path) ? '/' : ''}${encoded}`;
  const pattern = new RegExp(`(?<![\\w.\\/\\\\-])(?:${uri}|${raw})(?![\\w.%~-])`, windows ? 'gi' : 'g');
  return (text) => text.replace(pattern, () => replacement);
}

const localRoots = [{ root: tmpdir(), label: '[OS temp]' }, { root: homedir(), label: '[home]' }]
  .sort((a, b) => b.root.length - a.root.length)
  .map(({ root, label }) => pathRedactor(root, label));

export const redactLocalPaths = (text: string) => localRoots.reduce((value, redact) => redact(value), text);
