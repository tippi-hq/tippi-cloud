import {
  fromBase64Url,
  RegisterPhone,
  registrationHash,
  toBase64Url,
  WakeRequest,
} from '@tippi/relay-protocol';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { addressBlock } from '../address-block.js';
import type { Env } from '../device-object.js';
import { attestedEnvironment } from './app-attest.js';
import { isOurAndroidApp } from './google.js';
import type { PhoneObject, Registration } from './phone-object.js';

const MAX_BODY_BYTES = 32 * 1024;

/**
 * Wakes phones for the machines they are paired with. Only tippi's own relay does, whichever relay
 * those devices use to talk, because only it holds the keys from Apple and Google.
 */
export const push = new Hono<{ Bindings: Env }>();

push.use(bodyLimit({ maxSize: MAX_BODY_BYTES }));

// Checking a proof costs far more than anything else here, and Google does only so many a day.
push.use('/register', async (c, next) => {
  const address = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const { REGISTRATIONS_PER_ADDRESS, REGISTRATIONS_PER_NETWORK } = c.env;
  const allowed =
    (await REGISTRATIONS_PER_ADDRESS.limit({ key: addressBlock(address) })).success &&
    (await REGISTRATIONS_PER_NETWORK.limit({ key: addressBlock(address, 48) })).success;
  if (!allowed) return c.text('Too many registrations', 429);
  return next();
});

push.post('/register', async (c) => {
  const { data } = RegisterPhone.safeParse(await json(c));
  if (!data) return c.text('Bad request', 400);
  let registration: Registration | undefined;
  try {
    registration = await proven(c.env, new URL(c.req.url).host, data);
  } catch {
    return c.text('Could not check the app', 502);
  }
  if (!registration) return c.text('Not the tippi app', 403);
  await (await phone(c.env, data.key)).register(registration);
  return c.body(null, 204);
});

push.post('/wake', async (c) => {
  const { data } = WakeRequest.safeParse(await json(c));
  if (!data) return c.text('Bad request', 400);
  const result = await (await phone(c.env, data.key)).wake();
  if (result === 'sent') return c.body(null, 204);
  if (result === 'gone') return c.text('No phone has this key', 404);
  if (result === 'too_often') return c.text('Too often', 429);
  return c.text('Could not reach the phone', 502);
});

push.post('/forget', async (c) => {
  const { data } = WakeRequest.safeParse(await json(c));
  if (!data) return c.text('Bad request', 400);
  await (await phone(c.env, data.key)).forget();
  return c.body(null, 204);
});

function json(c: Context): Promise<unknown> {
  // What isn't JSON fails the schema.
  return c.req.json().catch(() => undefined);
}

/** By the key's hash, so that nothing the relay stores can wake anyone. */
async function phone(env: Env, key: string): Promise<DurableObjectStub<PhoneObject>> {
  const hash = await crypto.subtle.digest('SHA-256', fromBase64Url(key));
  return env.PHONES.getByName(toBase64Url(new Uint8Array(hash)));
}

/**
 * The registration, once Apple or Google has vouched for the app that made it. Throws if that can't be found
 * out right now.
 */
async function proven(
  env: Env,
  host: string,
  asked: RegisterPhone,
): Promise<Registration | undefined> {
  const { token } = asked;
  const hash = await registrationHash(host, asked);
  if (asked.platform === 'android') {
    const isOurs = await isOurAndroidApp(env, hash, asked.proof);
    return isOurs ? { platform: 'android', token } : undefined;
  }
  if (!env.APPLE_TEAM_ID) throw new Error('No Apple team');
  const bytes = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  const attested = { keyId: bytes(asked.keyId), proof: bytes(asked.proof) };
  const environment = await attestedEnvironment(env.APPLE_TEAM_ID, attested, hash);
  return environment && { platform: 'ios', token, development: environment === 'development' };
}
