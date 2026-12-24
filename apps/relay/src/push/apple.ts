import { APP_ID, type PushResult, type PushSecrets } from './env.js';
import { signInToken } from './sign-in-token.js';

/** Apple refuses a token over an hour old, and one that changes more often than every 20 minutes. */
const TOKEN_LASTS_MS = 40 * 60_000;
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

/** Shared by all phones that this copy of the relay wakes. */
let signIn: { token: string; keyId: string; at: number } | undefined;

/** Wakes an iPhone. `development` is for builds that come from Xcode. */
export async function wakeIPhone(
  { APNS_KEY, APNS_KEY_ID, APPLE_TEAM_ID }: PushSecrets,
  token: string,
  development: boolean,
): Promise<PushResult> {
  if (!APNS_KEY || !APNS_KEY_ID || !APPLE_TEAM_ID) return 'failed';
  const now = Date.now();
  if (signIn?.keyId !== APNS_KEY_ID || now - signIn.at > TOKEN_LASTS_MS) {
    const claims = { iss: APPLE_TEAM_ID, iat: Math.floor(now / 1000) };
    const header = { alg: 'ES256', kid: APNS_KEY_ID } as const;
    signIn = { token: await signInToken(APNS_KEY, header, claims), keyId: APNS_KEY_ID, at: now };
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
