import { expect, it } from 'vitest';
import { compactWhitespace, ensurePrefix, truncate } from './index.js';

it('shortens a longer word', () => {
  expect(truncate('garden', 3)).toBe('gar');
});

it('adds a missing prefix', () => {
  expect(ensurePrefix('draft', 're-')).toBe('re-draft');
});

it('flattens and trims whitespace', () => {
  expect(compactWhitespace('  two\n\twords ')).toBe('two words');
});
