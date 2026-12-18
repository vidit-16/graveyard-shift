import { expect, it } from 'vitest';
import { hasCodeExample } from './code-example.js';

it.each([
  ['LF with an info string and no final newline', 'reason\n```ts\nexample()\n```'],
  ['CRLF, indentation, and a longer closer with trailing tabs', 'reason\r\n   ```` ts\r\nexample()\r\n  ````` \t\r\nmore'],
  ['Unicode line boundaries and an opening info string ending at LF', 'reason\u2028```ts\u2029extra info\nexample()\u2028```\u2029more'],
  ['an empty example followed by a nonempty one', '```\n\u00a0\t\n```\n```ts\nx\n```'],
  ['a narrower backtick line as content', '````ts\n```\n````'],
  ['a valid pair after an unmatched wider opener', '`````ts\n````ts\nx\n````'],
  ['a bare CR after the closing fence', '```ts\nx\r```\rmore'],
])('finds a fenced example: %s', (_name, text) => {
  expect(hasCodeExample(text)).toBe(true);
});

it.each([
  ['empty body', '```\n```'],
  ['only whitespace in the body', '```\n\u00a0\t\u2028 \r\n```'],
  ['a closer already consumed by an empty example', '```\n```\nx\n```'],
  ['a narrower closer', '````ts\nx\n```'],
  ['closing fence with text after it', '```ts\nx\n```ts'],
  ['opening info string with a backtick', '```ts`\nx\n```'],
  ['backticks following a Unicode separator in the opening info string', '```ts\u2028has a `\nx\n```'],
  ['opening fence indented four spaces', 'reason\n    ```ts\nx\n```'],
  ['closing fence indented with a tab', '```ts\nx\n\t```'],
  ['bare CR instead of LF after an opener', '```ts\rx\r```'],
  ['an inline opener', 'reason ```ts\nx\n```'],
])('rejects a malformed or empty example: %s', (_name, text) => {
  expect(hasCodeExample(text)).toBe(false);
});

it('scans a long reply full of openers without a matching closer', () => {
  const text = `${'```ts\nexample()\n'.repeat(30_000)}\n${'`'.repeat(100_000)}not a closer`;
  expect(hasCodeExample(text)).toBe(false);
  expect(hasCodeExample(`${text}\n\`\`\``)).toBe(true);
});
