import { expect, it } from 'vitest';
import { addressBlock } from '../src/address-block.js';

it.each([
  ['203.0.113.7', '203.0.113.7'],
  ['::ffff:203.0.113.7', '203.0.113.7'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2'],
  ['2001:db8::1', '2001:db8:0:0'],
  ['2001:db8:1:2::', '2001:db8:1:2'],
  ['::1', '0:0:0:0'],
])('puts %s in the block %s', (address, block) => {
  expect(addressBlock(address)).toBe(block);
});
