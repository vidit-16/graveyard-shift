import { expect, it } from 'vitest';
import { itemLabel } from './index.js';

it('uses the plural for several items', () => {
  expect(itemLabel(3)).toBe('items');
});
