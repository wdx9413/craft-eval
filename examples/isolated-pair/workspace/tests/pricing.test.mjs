import assert from 'node:assert/strict';
import { discount, shipping, tax } from '../src/pricing.mjs';

switch (process.argv[2]) {
  case 'shipping':
    assert.deepEqual([99, 100, 101].map(shipping), [5, 0, 0]);
    break;
  case 'discount':
    assert.deepEqual([5, 10, 15].map(amount => discount(10, amount)), [5, 0, 0]);
    break;
  case 'tax':
    assert.deepEqual([14, 15, 16].map(tax), [1, 2, 2]);
    break;
  default:
    assert.fail('Unknown pricing task');
}
