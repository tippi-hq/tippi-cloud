import { evictDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { fromBase64Url, registrationHash, toBase64Url } from '@tippi/relay-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/device-object.js';
import type { Registration } from '../../src/push/phone-object.js';
import worker from '../../src/worker.js';
import sample from './apple-sample.json' with { type: 'json' };

interface Verdict {
  requestDetails: { requestPackageName: string; nonce: string; timestampMillis: string };
  appIntegrity: { appRecognitionVerdict: string };
  deviceIntegrity: { deviceRecognitionVerdict: string[] };
}

const relay = env as Env;
const IPHONE = 'ab'.repeat(32);
const newKey = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

/** What Apple and Google were asked, and what they answer. */
let asked: { url: URL; request: Request; body: string }[];
let answers: Record<string, () => Response>;
/** Google's verdict on an app, which a test can change. */
let verdict: Verdict;

beforeEach(() => {
  asked = [];
  answers = {
    'oauth2.googleapis.com': () =>
      Response.json({ access_token: 'google-access', expires_in: 3600 }),
    'playintegrity.googleapis.com': () => Response.json({ tokenPayloadExternal: verdict }),
    'fcm.googleapis.com': () => Response.json({ name: 'sent' }),
    'api.push.apple.com': () => new Response(null),
    'api.sandbox.push.apple.com': () => new Response(null),
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    asked.push({ url, request, body: await request.clone().text() });
    return answers[url.host]?.() ?? new Response(null, { status: 500 });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const to = (host: string) => asked.filter(({ url }) => url.host === host);

/** Its own unless a test says otherwise, so that no test uses up another's allowance. */
let addresses = 0;
const someAddress = () => `2001:db8:${++addresses}::1`;

function post(path: string, body: unknown, address = someAddress()): Response | Promise<Response> {
  return worker.fetch(
    new Request(`https://relay.example.com/v1/push/${path}`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': address },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    relay,
  );
}
const wake = async (key: string) => (await post('wake', { key })).status;

/** Skips the proof, which only a real iPhone can make. */
async function registered(registration: Registration, key = newKey()): Promise<string> {
  await (await phone(key)).register(registration);
  return key;
}
async function phone(key: string) {
  const hash = await crypto.subtle.digest('SHA-256', fromBase64Url(key));
  return relay.PHONES.getByName(toBase64Url(new Uint8Array(hash)));
}

describe('an Android phone', () => {
  const token = 'cIk7TESTinstallation-id';
  async function register(change: { [Part in keyof Verdict]?: Partial<Verdict[Part]> } = {}) {
    const key = newKey();
    const nonce = toBase64Url(await registrationHash('relay.example.com', { key, token }));
    verdict = {
      requestDetails: {
        requestPackageName: 'dev.tippi.mobile',
        nonce,
        timestampMillis: String(Date.now()),
        ...change.requestDetails,
      },
      appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', ...change.appIntegrity },
      deviceIntegrity: {
        deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'],
        ...change.deviceIntegrity,
      },
    };
    const { status } = await post('register', { platform: 'android', key, token, proof: 'proof' });
    return { key, status };
  }

  it('is woken with an empty message once Google vouches for its app', async () => {
    const { key, status } = await register();
    expect(status).toBe(204);
    expect(await wake(key)).toBe(204);
    const [sent] = to('fcm.googleapis.com');
    expect(sent?.url.pathname).toBe('/v1/projects/tippi-test/messages:send');
    expect(sent?.request.headers.get('authorization')).toBe('Bearer google-access');
    expect(JSON.parse(sent?.body ?? '')).toEqual({
      message: { fid: token, android: { priority: 'HIGH', ttl: '86400s' } },
    });
  });

  it.each<[string, { [Part in keyof Verdict]?: Partial<Verdict[Part]> }]>([
    ['another app', { requestDetails: { requestPackageName: 'com.example.copy' } }],
    ['a changed copy', { appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' } }],
    ['no real phone', { deviceIntegrity: { deviceRecognitionVerdict: [] } }],
    ['another registration', { requestDetails: { nonce: newKey() } }],
    ['an hour old', { requestDetails: { timestampMillis: String(Date.now() - 3_600_000) } }],
  ])('is refused when it is %s', async (_what, change) => {
    const { key, status } = await register(change);
    expect(status).toBe(403);
    expect(await wake(key)).toBe(404);
  });

  it('is refused when Google can’t read its proof', async () => {
    answers['playintegrity.googleapis.com'] = () => new Response(null, { status: 400 });
    expect((await register()).status).toBe(403);
  });

  it.each([401, 403, 429, 503])('is told to try again when Google answers %i', async (status) => {
    answers['playintegrity.googleapis.com'] = () => new Response(null, { status });
    expect((await register()).status).toBe(502);
  });

  it('is refused after ten registrations a minute from one address', async () => {
    const address = someAddress();
    const body = () => ({ platform: 'android', key: newKey(), token, proof: 'proof' });
    answers['playintegrity.googleapis.com'] = () => new Response(null, { status: 400 });
    const results: number[] = [];
    for (let count = 0; count < 11; count++) {
      results.push((await post('register', body(), address)).status);
    }
    expect(results).toEqual([...Array(10).fill(403), 429]);
    expect(to('playintegrity.googleapis.com')).toHaveLength(10);
  });

  it('is forgotten once Google says that the app is gone', async () => {
    const { key } = await register();
    answers['fcm.googleapis.com'] = () => new Response(null, { status: 404 });
    expect(await wake(key)).toBe(404);
    answers['fcm.googleapis.com'] = () => new Response(null);
    expect(await wake(key)).toBe(404);
  });
});

describe('an iPhone', () => {
  it('is woken by a push that says nothing about the news', async () => {
    const key = await registered({ platform: 'ios', token: IPHONE, development: false });
    expect(await wake(key)).toBe(204);
    const [sent] = to('api.push.apple.com');
    expect(sent?.url.pathname).toBe(`/3/device/${IPHONE}`);
    expect(sent?.request.headers.get('apns-topic')).toBe('dev.tippi.mobile');
    expect(sent?.body).toBe(
      '{"aps":{"alert":{"title":"tippi","body":"There’s news from one of your machines."},"mutable-content":1}}',
    );
  });

  it('is asked for with a signature that Apple can check, used for all of them', async () => {
    for (let count = 0; count < 2; count++) {
      await wake(await registered({ platform: 'ios', token: IPHONE, development: false }));
    }
    const [first, second] = to('api.push.apple.com').map(({ request }) =>
      request.headers.get('authorization'),
    );
    expect(first).toBe(second);
    const [header, claims, signature] = (first ?? '').replace('bearer ', '').split('.');
    const read = (part = '') => JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
    expect(read(header)).toEqual({ alg: 'ES256', kid: 'KEY0000001' });
    expect(read(claims)).toEqual({ iss: '1234567890', iat: expect.any(Number) });
    expect(fromBase64Url(signature ?? '')).toHaveLength(64);
  });

  it('is asked for with the same signature by every copy of the relay', async () => {
    const get = () =>
      relay.APPLE_SIGN_IN.getByName('test').get(relay.APNS_KEY ?? '', 'KEY0000001', '1234567890');
    const [first, second] = await Promise.all([get(), get()]);
    expect(second).toEqual(first);
    await evictDurableObject(relay.APPLE_SIGN_IN.getByName('test'));
    expect(await get()).toEqual(first);
  });

  it('is still there when Apple can’t be reached', async () => {
    const key = await registered({ platform: 'ios', token: IPHONE, development: false });
    answers['api.push.apple.com'] = () => {
      throw new TypeError('Network connection lost');
    };
    expect(await wake(key)).toBe(502);
    answers['api.push.apple.com'] = () => new Response(null);
    expect(await wake(key)).toBe(204);
  });

  it('keeps a token that it registers while the old one is refused', async () => {
    const old = { platform: 'ios', token: IPHONE, development: false } as const;
    const key = await registered(old);
    const { promise: refusal, resolve: refuse } = Promise.withResolvers<void>();
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await refusal;
      return Response.json({ reason: 'Unregistered' }, { status: 410 });
    });
    const waking = wake(key);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await registered({ ...old, token: 'cd'.repeat(32) }, key);
    refuse();
    expect(await waking).toBe(204);
    expect(to('api.push.apple.com').map(({ url }) => url.pathname)).toEqual([
      `/3/device/${'cd'.repeat(32)}`,
    ]);
    expect(await wake(key)).toBe(204);
  });

  it('that runs a build from Xcode is woken through Apple’s test servers', async () => {
    await wake(await registered({ platform: 'ios', token: IPHONE, development: true }));
    expect(asked.map(({ url }) => url.host)).toEqual(['api.sandbox.push.apple.com']);
  });

  it.each([
    [410, 'Unregistered', 404],
    [400, 'BadDeviceToken', 404],
    [403, 'InvalidProviderToken', 502],
    [500, 'InternalServerError', 502],
  ])('is forgotten only when it is gone (%i %s)', async (status, reason, expected) => {
    const key = await registered({ platform: 'ios', token: IPHONE, development: false });
    answers['api.push.apple.com'] = () => Response.json({ reason }, { status });
    expect(await wake(key)).toBe(expected);
    answers['api.push.apple.com'] = () => new Response(null);
    expect(await wake(key)).toBe(expected === 404 ? 404 : 204);
  });

  it('is refused with a proof that another app made for something else', async () => {
    const key = newKey();
    const { keyId, attestation: proof } = sample;
    const body = { platform: 'ios', key, token: IPHONE, keyId, proof };
    expect((await post('register', body)).status).toBe(403);
    expect(await wake(key)).toBe(404);
  });
});

describe('a wake key', () => {
  it('works for one phone, until it is forgotten', async () => {
    const key = await registered({ platform: 'ios', token: IPHONE, development: false });
    expect(await wake(newKey())).toBe(404);
    expect((await post('forget', { key })).status).toBe(204);
    expect(await wake(key)).toBe(404);
    expect(asked).toHaveLength(0);
  });

  it('wakes a phone 20 times at once, and no more', async () => {
    const key = await registered({ platform: 'ios', token: IPHONE, development: false });
    const results = await Promise.all(Array.from({ length: 22 }, () => wake(key)));
    expect(results.filter((status) => status === 204)).toHaveLength(20);
    expect(results.filter((status) => status === 429)).toHaveLength(2);
    // The object forgets what is only in memory after a few idle seconds.
    await evictDurableObject(await phone(key));
    expect(await wake(key)).toBe(429);
  });
});

it.each([
  ['no JSON', 'key'],
  ['a short key', { key: 'a' }],
  ['more than a key', { key: 'A'.repeat(43), token: IPHONE }],
])('refuses to wake with %s', async (_what, body) => {
  expect((await post('wake', body)).status).toBe(400);
});

it.each([
  ['no proof', { platform: 'ios', key: 'A'.repeat(43), token: IPHONE }],
  [
    'a token that is a path',
    { platform: 'ios', key: 'A'.repeat(43), token: '../../x', keyId: '', proof: '' },
  ],
])('refuses a registration with %s', async (_what, body) => {
  expect((await post('register', body)).status).toBe(400);
});

it('refuses a body too large to be a registration', async () => {
  expect((await post('register', 'x'.repeat(40_000))).status).toBe(413);
});
