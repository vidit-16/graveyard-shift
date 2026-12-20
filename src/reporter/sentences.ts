import { oneLine } from '../scout/log.js';

const abbreviations = new Set(['st', 'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'vs', 'etc', 'e.g', 'i.e', 'a.m', 'p.m', 'no', 'fig', 'rev']);
const letter = /[a-z]/i;
const tokenChar = /[\w.]/;
const nextChar = /[\s"'”’)}\]]/;

export function firstSentence(input: string): string {
  const text = oneLine(input);
  let token = 0;
  let codeUntil = -1;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? '';
    const next = text[i + 1] ?? '';
    if (char === '`' && i > codeUntil) codeUntil = text.indexOf('`', i + 1);
    if (i <= codeUntil) { token = i + 1; continue; }
    if (char === '.' || char === '!' || char === '?') {
      if (next && !nextChar.test(next)) continue;
      if (char === '.' && next) {
        const word = text.slice(token, i);
        const last = word.slice(word.lastIndexOf('.') + 1);
        if (abbreviations.has(word.toLowerCase()) || (last.length === 1 && letter.test(last))) continue;
      }
      let end = i + 1;
      while ('"\'”’)}]'.includes(text[end] ?? '\0')) end++;
      if (end === text.length || text[end] === ' ') return text.slice(0, end);
    }
    if (!tokenChar.test(char)) token = i + 1;
  }
  return text;
}
