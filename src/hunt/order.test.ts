import { expect, it } from 'vitest';
import type { Survivor } from '../scout/survivors.js';
import { orderCandidates } from './order.js';

it('round-robins files within each failure tier and leaves strings last within a file', () => {
  const candidate = (file: string, mutatorName: string, failures = 0) => ({ failures, item: {
    file, mutatorName, line: 1, column: 1, endLine: 1, endColumn: 2,
    originalLine: 'x', mutatedLine: 'y', replacement: 'y', status: 'Survived',
  } satisfies Survivor });
  const string = candidate('a', 'StringLiteral');
  const equality = candidate('a', 'EqualityOperator');
  const logical = candidate('b', 'LogicalOperator');
  const arithmetic = candidate('a', 'ArithmeticOperator');
  const conditional = candidate('b', 'ConditionalExpression', 1);
  expect(orderCandidates([string, conditional, equality, logical, arithmetic]))
    .toEqual([equality, logical, arithmetic, string, conditional]);
});
