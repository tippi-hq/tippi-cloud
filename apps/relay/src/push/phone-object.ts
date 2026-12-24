import { DurableObject } from 'cloudflare:workers';
import { RateLimiter } from '@tippi/relay-protocol';
import { wakeIPhone } from './apple.js';
import type { PushResult, PushSecrets } from './env.js';
import { wakeAndroid } from './google.js';

/** The app registers again every month, so what is older belongs to a phone that is gone. */
const FORGET_AFTER_MS = 90 * 24 * 60 * 60_000;
/** One machine can wake a phone this often: a burst, and then once a minute. */
const WAKES = { burst: 20, perSecond: 1 / 60 };

export type Registration =
  { platform: 'ios'; token: string; development: boolean } | { platform: 'android'; token: string };

/** A phone as one machine can wake it. It is named by the hash of the key, never by the key. */
export class PhoneObject extends DurableObject<PushSecrets> {
  // Lost when the object sleeps. That takes a while without wakes, which would have refilled some.
  readonly #limiter = new RateLimiter(WAKES);

  async register(registration: Registration): Promise<void> {
    this.ctx.storage.kv.put('registration', registration);
    await this.ctx.storage.setAlarm(Date.now() + FORGET_AFTER_MS);
  }

  async wake(): Promise<PushResult | 'too_often'> {
    const phone = this.ctx.storage.kv.get<Registration>('registration');
    if (!phone) return 'gone';
    if (!this.#limiter.take(Date.now())) return 'too_often';
    const result =
      phone.platform === 'ios'
        ? await wakeIPhone(this.env, phone.token, phone.development)
        : await wakeAndroid(this.env, phone.token);
    if (result === 'gone') await this.forget();
    return result;
  }

  async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
