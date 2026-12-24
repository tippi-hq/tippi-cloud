import type { Env } from '../device-object.js';
import { isFresh, type SignIn } from './apple-sign-in.js';
import { APP_ID, type PushResult } from './env.js';

/** Older news than this can wait until the app is opened. */
const KEEP_TRYING_S = 24 * 60 * 60;
const GONE = ['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'ExpiredToken'];

/** Shown only if the app can't fetch the news in time. It says nothing about them. */
const PAYLOAD = JSON.stringify({
  aps: {
    alert: { title: 'tippi', body: 'There’s news from one of your machines.' },
    'mutable-content': 1,
  },
});

/** Spares this copy of the relay from asking for it with every push. */
let signIn: SignIn | undefined;

/** Wakes an iPhone. `development` is for builds that come from Xcode. */
export async function wakeIPhone(
  { APNS_KEY, APNS_KEY_ID, APPLE_TEAM_ID, APPLE_SIGN_IN }: Env,
  token: string,
  development: boolean,
): Promise<PushResult> {
  if (!APNS_KEY || !APNS_KEY_ID || !APPLE_TEAM_ID) return 'failed';
  const now = Date.now();
  if (!signIn || !isFresh(signIn, APNS_KEY_ID, now)) {
    signIn = await APPLE_SIGN_IN.getByName('one').get(APNS_KEY, APNS_KEY_ID, APPLE_TEAM_ID);
  }
  const host = development ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  const response = await fetch(`https://${host}/3/device/${token}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${signIn.token}`,
      'apns-topic': APP_ID,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(now / 1000) + KEEP_TRYING_S),
    },
    body: PAYLOAD,
  });
  if (response.ok) return 'sent';
  const { reason } = await response.json<{ reason?: string }>().catch(() => ({ reason: '' }));
  return reason && GONE.includes(reason) ? 'gone' : 'failed';
}
