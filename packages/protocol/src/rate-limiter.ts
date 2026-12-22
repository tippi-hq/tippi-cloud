/** Limits how fast one connection sends, with room for short bursts. */
export class RateLimiter {
  #tokens: number;
  #updatedAt = 0;

  constructor(private readonly limit: { readonly burst: number; readonly perSecond: number }) {
    this.#tokens = limit.burst;
  }

  /** Takes one message from the allowance. Returns false when it is used up. */
  take(now: number): boolean {
    const refill = (Math.max(0, now - this.#updatedAt) / 1000) * this.limit.perSecond;
    this.#tokens = Math.min(this.limit.burst, this.#tokens + refill);
    this.#updatedAt = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}
