import { expect, it } from 'vitest';
import { larger } from './index.js';

it('takes the larger value in either order', () => {
  expect(larger(3, 2)).toBe(3);
  expect(larger(2, 3)).toBe(3);
  expect(larger(3, 3)).toBe(3);
});
