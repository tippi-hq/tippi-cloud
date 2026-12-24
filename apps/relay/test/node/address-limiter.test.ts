import { expect, it } from 'vitest';
import { AddressLimiter } from '../../src/node/address-limiter.js';

it('caps a whole IPv6 network, and starts again each minute', () => {
  const limiter = new AddressLimiter();
  const connect = (network: string, now = 0) =>
    Array.from({ length: 1300 }, (_, index) =>
      limiter.take(`2001:db8:${network}:${index.toString(16)}::1`, now),
    ).filter(Boolean).length;
  expect(connect('1')).toBe(1200);
  expect(connect('2')).toBe(1200);
  expect(connect('1', 60_000)).toBe(1200);
});
