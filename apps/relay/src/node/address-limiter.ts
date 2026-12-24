import type { IncomingMessage } from 'node:http';
import { addressBlock } from '../address-block.js';

/** For each customer, and for the largest IPv6 blocks that one customer can get. */
const CONNECTIONS_PER_MINUTE = { 64: 120, 48: 1200 };

/** Caps new connections from one network address, as Cloudflare does for the hosted relay. */
export class AddressLimiter {
  readonly #counts = new Map<string, number>();
  #minute = 0;

  take(address: string, now: number): boolean {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#counts.clear();
    }
    return this.#count(address, 64) && this.#count(address, 48);
  }

  #count(address: string, bits: 48 | 64): boolean {
    const block = `${addressBlock(address, bits)}/${bits}`;
    const count = (this.#counts.get(block) ?? 0) + 1;
    this.#counts.set(block, count);
    return count <= CONNECTIONS_PER_MINUTE[bits];
  }
}

/** Some proxies add the port, as in 192.0.2.1:5000 or [2001:db8::1]:5000. It differs every time. */
function withoutPort(address: string): string {
  return address.replace(/^\[(.+)\](:\d+)?$/, '$1').replace(/^([\d.]+):\d+$/, '$1');
}

/** The address a request comes from. */
export function addressOf(request: IncomingMessage, trustProxy: boolean): string {
  const direct = request.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return direct;
  // The proxy adds the real address at the end. Anything before that is only what a client claimed.
  const forwarded = request.headers['x-forwarded-for'];
  const last = String(forwarded ?? '')
    .split(',')
    .at(-1)
    ?.trim();
  return last ? withoutPort(last) : direct;
}
