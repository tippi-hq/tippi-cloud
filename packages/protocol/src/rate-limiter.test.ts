import { expect, it } from 'vitest';
import { DEVICE_PACE, RATE_LIMIT } from './limits.js';
import { RateLimiter } from './rate-limiter.js';

it("keeps a busy device under the relay's limit when the network bunches messages up", () => {
  const device = new RateLimiter(DEVICE_PACE);
  const relay = new RateLimiter(RATE_LIMIT);
  let accepted = true;
  for (let now = 1_000_000; now < 1_060_000; now += 5) {
    if (!device.take(now)) continue;
    // The network delivers everything sent during each two seconds at the end of them.
    const arrival = Math.ceil(now / 2000) * 2000;
    accepted &&= relay.take(arrival);
  }
  expect(accepted).toBe(true);
});
