import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../device-object.js';
import { wakeIPhone } from './apple.js';
import type { PushResult } from './env.js';
import { wakeAndroid } from './google.js';

/** The app registers again every month, so what is older belongs to a phone that is gone. */
const FORGET_AFTER_MS = 90 * 24 * 60 * 60_000;
/** One machine can wake a phone this often: a burst, and then once a minute. */
const WAKES = { burst: 20, refillMs: 60_000 };

export type Registration =
  { platform: 'ios'; token: string; development: boolean } | { platform: 'android'; token: string };

/** A phone as one machine can wake it. It is named by the hash of the key, never by the key. */
export class PhoneObject extends DurableObject<Env> {
  async register(registration: Registration): Promise<void> {
    this.ctx.storage.kv.put('registration', registration);
    await this.ctx.storage.setAlarm(Date.now() + FORGET_AFTER_MS);
  }

  async wake(): Promise<PushResult | 'too_often'> {
    const phone = this.ctx.storage.kv.get<Registration>('registration');
    if (!phone) return 'gone';
    if (!this.#mayWake(Date.now())) return 'too_often';
    const result = await this.#push(phone);
    if (result !== 'gone') return result;
    const current = this.ctx.storage.kv.get<Registration>('registration');
    // The app has registered a new token since. That one isn't gone.
    if (current && current.token !== phone.token) return this.#push(current);
    await this.forget();
    return 'gone';
  }

  async #push(phone: Registration): Promise<PushResult> {
    try {
      return phone.platform === 'ios'
        ? await wakeIPhone(this.env, phone.token, phone.development)
        : await wakeAndroid(this.env, phone.token);
    } catch {
      // Apple or Google couldn't be reached, or answered something else than they should.
      return 'failed';
    }
  }

  /** Stored, because the object forgets what is only in memory after seconds without a wake. */
  #mayWake(now: number): boolean {
    const { kv } = this.ctx.storage;
    const { left, at } = kv.get<{ left: number; at: number }>('wakes') ?? {
      left: WAKES.burst,
      at: now,
    };
    const refilled = Math.min(WAKES.burst, left + Math.max(0, now - at) / WAKES.refillMs);
    if (refilled < 1) return false;
    kv.put('wakes', { left: refilled - 1, at: now });
    return true;
  }

  async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
