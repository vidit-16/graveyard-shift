/** Shorten text to at most max ASCII characters, with no added suffix. */
export function truncate(text: string, max: number): string {
  return text.slice(0, Math.max(0, max));
}

/** Add a prefix only when it is not already present. */
export function ensurePrefix(text: string, prefix: string): string {
  return text.startsWith(prefix) ? text : prefix + text;
}

/** Keep runs of words on one line, separated by a single space. */
export function compactWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}
