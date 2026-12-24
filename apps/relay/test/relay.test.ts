import {
  createExecutionContext,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import {
  AUTH_TIMEOUT_MS,
  authBytes,
  type ClientFrame,
  CloseCode,
  deviceIdFor,
  INVITE_TTL_MS,
  MAX_FINDS,
  MAX_PAYLOAD_BYTES,
  MAX_PEERS,
  RATE_LIMIT,
  RelayFrame,
  SUBPROTOCOL,
  toBase64Url,
} from '@tippi/relay-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeObject } from '../src/code-object.js';
import type { Env } from '../src/device-object.js';
import worker from '../src/worker.js';

const testEnv = env as unknown as Env;
const HOST = 'relay.test';
const randomId = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const payload = toBase64Url(new Uint8Array([1, 2, 3]));

/** A device that speaks the raw protocol, so tests can also send things a real one never would. */
class TestDevice {
  readonly #frames: RelayFrame[] = [];
  readonly #waiting: ((frame: RelayFrame) => void)[] = [];
  readonly closed: Promise<number>;
  #nextId = 0;

  private constructor(
    readonly id: string,
    private readonly keys: CryptoKeyPair,
    private readonly publicKey: string,
    private readonly socket: WebSocket,
  ) {
    this.closed = new Promise((resolve) => {
      socket.addEventListener('close', ({ code }) => resolve(code));
    });
    socket.addEventListener('message', ({ data }) => {
      const frame = RelayFrame.parse(JSON.parse(String(data)));
      const waiting = this.#waiting.shift();
      if (waiting) waiting(frame);
      else this.#frames.push(frame);
    });
    socket.accept();
  }

  static async open(claimedId?: string, keys?: CryptoKeyPair): Promise<TestDevice> {
    const pair =
      keys ??
      ((await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair);
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
    );
    const id = claimedId ?? (await deviceIdFor(raw));
    const response = await connect(`${SUBPROTOCOL}, ${id}`);
    if (!response.webSocket) throw new Error(`Refused with ${response.status}`);
    return new TestDevice(id, pair, toBase64Url(raw), response.webSocket);
  }

  static async signedIn(keys?: CryptoKeyPair): Promise<TestDevice> {
    const device = await TestDevice.open(undefined, keys);
    await device.signIn();
    expect(await device.next()).toEqual({ type: 'ready' });
    return device;
  }

  async signIn(host = HOST): Promise<void> {
    const challenge = await this.next();
    if (challenge.type !== 'challenge') throw new Error('Expected a challenge');
    const signature = await crypto.subtle.sign(
      'Ed25519',
      this.keys.privateKey,
      authBytes(host, this.id, challenge.nonce),
    );
    this.send({
      type: 'auth',
      publicKey: this.publicKey,
      signature: toBase64Url(new Uint8Array(signature)),
    });
  }

  reconnect(): Promise<TestDevice> {
    return TestDevice.signedIn(this.keys);
  }

  next(): Promise<RelayFrame> {
    const frame = this.#frames.shift();
    return frame ? Promise.resolve(frame) : new Promise((resolve) => this.#waiting.push(resolve));
  }

  send(frame: ClientFrame): void {
    this.socket.send(JSON.stringify(frame));
  }

  raw(data: string | ArrayBuffer): void {
    this.socket.send(data);
  }

  close(): void {
    this.socket.close();
  }

  /** Sends a request and returns the relay's answer: 'ok' or an error code. */
  async ask(request: Record<string, unknown> & { type: ClientFrame['type'] }): Promise<string> {
    this.send({ ...request, id: this.#nextId++ } as ClientFrame);
    const answer = await this.next();
    if (answer.type === 'error') return answer.code;
    return answer.type;
  }
}

async function connect(
  protocols: string | undefined,
  address = randomId(),
  env = testEnv,
): Promise<Response> {
  const headers = new Headers({ Upgrade: 'websocket', 'CF-Connecting-IP': address });
  if (protocols) headers.set('Sec-WebSocket-Protocol', protocols);
  const request = new Request(`https://${HOST}/v1/connect`, { headers });
  return worker.fetch(request, env, createExecutionContext());
}

const idOf = (frame: RelayFrame | undefined) => (frame && 'id' in frame ? frame.id : -1);

/** Two devices that joined with a code but haven't confirmed yet. */
async function joined() {
  const host = await TestDevice.signedIn();
  const guest = await TestDevice.signedIn();
  const invite = randomId();
  expect(await host.ask({ type: 'invite', invite })).toBe('ok');
  expect(await guest.ask({ type: 'join', host: host.id, invite })).toBe('ok');
  expect(await host.next()).toEqual({ type: 'joined', peer: guest.id, invite });
  return { host, guest, invite };
}

async function paired() {
  const { host, guest } = await joined();
  expect(await host.ask({ type: 'confirm', peer: guest.id })).toBe('ok');
  expect(await guest.ask({ type: 'confirm', peer: host.id })).toBe('ok');
  return { host, guest };
}

/** Fills all but this many of the device's places for peers. */
async function fillPeers(device: TestDevice, left = 0): Promise<void> {
  // Makes the tables.
  await device.ask({ type: 'invite', invite: randomId() });
  await runInDurableObject(testEnv.DEVICES.getByName(device.id), (_object, { storage }) => {
    for (let count = left; count < MAX_PEERS; count++) {
      storage.sql.exec(`INSERT INTO peers (device, id) VALUES ('', ?)`, randomId());
    }
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('signing in', () => {
  it('accepts a device that holds the key behind its ID', async () => {
    await TestDevice.signedIn();
  });

  it('refuses a device that claims another ID', async () => {
    const impostor = await TestDevice.open(randomId());
    await impostor.signIn();
    expect(await impostor.closed).toBe(CloseCode.authFailed);
  });

  it('refuses a sign-in made for another relay', async () => {
    const device = await TestDevice.open();
    await device.signIn('evil-relay.test');
    expect(await device.closed).toBe(CloseCode.authFailed);
  });

  it('refuses requests before signing in', async () => {
    const device = await TestDevice.open();
    device.send({ type: 'invite', id: 0, invite: randomId() });
    expect(await device.closed).toBe(CloseCode.authFailed);
  });

  it('keeps the newest connection of a device', async () => {
    const first = await TestDevice.signedIn();
    const second = await first.reconnect();
    expect(await first.closed).toBe(CloseCode.replaced);
    expect(await second.ask({ type: 'invite', invite: randomId() })).toBe('ok');
  });

  it("doesn't let an unproven connection push out the real one", async () => {
    const real = await TestDevice.signedIn();
    const impostor = await TestDevice.open(real.id);
    await impostor.signIn();
    expect(await impostor.closed).toBe(CloseCode.authFailed);
    expect(await real.ask({ type: 'invite', invite: randomId() })).toBe('ok');
  });

  it("doesn't let a crowd of unproven connections lock the real device out", async () => {
    const real = await TestDevice.signedIn();
    const crowd: TestDevice[] = [];
    for (let count = 0; count < 12; count++) crowd.push(await TestDevice.open(real.id));
    expect(await crowd[0]?.closed).toBe(CloseCode.authFailed);
    const again = await real.reconnect();
    expect(await again.ask({ type: 'invite', invite: randomId() })).toBe('ok');
  });

  it('stores nothing for an ID nobody signs in with', async () => {
    const id = randomId();
    await TestDevice.open(id);
    const tables = await runInDurableObject(testEnv.DEVICES.getByName(id), (_object, { storage }) =>
      storage.sql
        .exec(`SELECT name FROM sqlite_master WHERE name IN ('peers', 'invites')`)
        .toArray(),
    );
    expect(tables).toEqual([]);
  });

  it.each([undefined, SUBPROTOCOL, `${SUBPROTOCOL}, nope`, `other, ${randomId()}`])(
    'refuses a connection offering %s',
    async (protocols) => {
      expect((await connect(protocols)).status).toBe(400);
    },
  );
});

describe('pairing', () => {
  it('lets a code be used once', async () => {
    const { host, invite } = await joined();
    const second = await TestDevice.signedIn();
    expect(await second.ask({ type: 'join', host: host.id, invite })).toBe('invite_invalid');
    expect(await second.ask({ type: 'send', to: host.id, payload })).toBe('not_paired');
  });

  it('refuses a code nobody opened', async () => {
    const host = await TestDevice.signedIn();
    const guest = await TestDevice.signedIn();
    const join = { type: 'join', host: host.id, invite: randomId() } as const;
    expect(await guest.ask(join)).toBe('invite_invalid');
  });

  it('refuses an expired code', async () => {
    const host = await TestDevice.signedIn();
    const guest = await TestDevice.signedIn();
    const invite = randomId();
    await host.ask({ type: 'invite', invite });
    vi.useFakeTimers({ now: Date.now() + INVITE_TTL_MS, toFake: ['Date'] });
    expect(await guest.ask({ type: 'join', host: host.id, invite })).toBe('invite_invalid');
  });

  it('closes open codes when the device showing them reconnects', async () => {
    const host = await TestDevice.signedIn();
    const guest = await TestDevice.signedIn();
    const invite = randomId();
    await host.ask({ type: 'invite', invite });
    await host.reconnect();
    expect(await guest.ask({ type: 'join', host: host.id, invite })).toBe('invite_invalid');
  });

  it.each(['invite', 'publish'] as const)(
    'tells a device with no room for another peer that its code is used up: %s',
    async (type) => {
      const host = await TestDevice.signedIn();
      const guest = await TestDevice.signedIn();
      const invite = randomId();
      await fillPeers(host);
      expect(await host.ask({ type, invite })).toBe('ok');
      const use =
        type === 'invite' ? ({ type: 'join', host: host.id } as const) : { type: 'find' as const };
      expect(await guest.ask({ ...use, invite })).toBe('too_many_peers');
      expect(await host.next()).toEqual({ type: 'joined', peer: guest.id, invite });
      expect(await host.next()).toEqual({ type: 'unpaired', peer: guest.id });
      expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('not_paired');
    },
  );

  it("isn't used up by a device that has no room for another peer", async () => {
    const [host, full, guest] = [
      await TestDevice.signedIn(),
      await TestDevice.signedIn(),
      await TestDevice.signedIn(),
    ];
    const invite = randomId();
    await host.ask({ type: 'invite', invite });
    await fillPeers(full);
    expect(await full.ask({ type: 'join', host: host.id, invite })).toBe('too_many_peers');
    expect(await guest.ask({ type: 'join', host: host.id, invite })).toBe('ok');
  });

  it("doesn't tell a stranger whether a device is online", async () => {
    const guest = await TestDevice.signedIn();
    const offline = { type: 'join', host: randomId(), invite: randomId() } as const;
    expect(await guest.ask(offline)).toBe('invite_invalid');
  });

  it('survives a wrong code sent at the same time as the right one', async () => {
    const host = await TestDevice.signedIn();
    const guest = await TestDevice.signedIn();
    const invite = randomId();
    await host.ask({ type: 'invite', invite });
    guest.send({ type: 'join', id: 1, host: host.id, invite });
    guest.send({ type: 'join', id: 2, host: host.id, invite: randomId() });
    const answers = [await guest.next(), await guest.next()];
    expect(answers).toContainEqual({ type: 'ok', id: 1 });
    expect(answers).toContainEqual({ type: 'error', id: 2, code: 'invite_invalid' });
    expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('ok');
  });

  it('ends a pairing that neither device confirms in time', async () => {
    const { host, guest } = await joined();
    vi.useFakeTimers({ now: Date.now() + INVITE_TTL_MS, toFake: ['Date'] });
    expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('not_paired');
  });

  it('keeps a confirmed pairing', async () => {
    const { host, guest } = await paired();
    vi.useFakeTimers({ now: Date.now() + INVITE_TTL_MS, toFake: ['Date'] });
    expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('ok');
    expect(await host.next()).toEqual({ type: 'message', from: guest.id, payload });
  });

  it('limits open codes', async () => {
    const host = await TestDevice.signedIn();
    for (let count = 0; count < 5; count++) await host.ask({ type: 'invite', invite: randomId() });
    expect(await host.ask({ type: 'invite', invite: randomId() })).toBe('too_many_invites');
  });

  it('stops messages both ways after either device unpairs', async () => {
    const { host, guest } = await paired();
    expect(await guest.ask({ type: 'unpair', peer: host.id })).toBe('ok');
    expect(await host.next()).toEqual({ type: 'unpaired', peer: guest.id });
    expect(await host.ask({ type: 'send', to: guest.id, payload })).toBe('not_paired');
    expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('not_paired');
  });
});

describe('published codes', () => {
  async function published() {
    const host = await TestDevice.signedIn();
    const guest = await TestDevice.signedIn();
    const invite = randomId();
    expect(await host.ask({ type: 'publish', invite })).toBe('ok');
    return { host, guest, invite };
  }

  it('lead to the device that published them, once', async () => {
    const { host, guest, invite } = await published();
    guest.send({ type: 'find', id: 1, invite });
    expect(await guest.next()).toEqual({ type: 'found', id: 1, host: host.id });
    expect(await host.next()).toEqual({ type: 'joined', peer: guest.id, invite });
    expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('ok');
    const second = await TestDevice.signedIn();
    expect(await second.ask({ type: 'find', invite })).toBe('invite_invalid');
    expect(await second.ask({ type: 'join', host: host.id, invite })).toBe('invite_invalid');
  });

  it('belong to one device at a time', async () => {
    const { host, guest, invite } = await published();
    expect(await guest.ask({ type: 'publish', invite })).toBe('invite_taken');
    // Refused for real: it isn't left open on the second device either.
    const stored = await runInDurableObject(
      testEnv.DEVICES.getByName(guest.id),
      (_object, { storage }) => storage.sql.exec(`SELECT id FROM invites`).toArray(),
    );
    expect(stored).toEqual([]);
    const third = await TestDevice.signedIn();
    third.send({ type: 'find', id: 9, invite });
    expect(await third.next()).toEqual({ type: 'found', id: 9, host: host.id });
  });

  it('expire, and can then be used by another device', async () => {
    const { guest, invite } = await published();
    vi.useFakeTimers({ now: Date.now() + INVITE_TTL_MS, toFake: ['Date'] });
    const third = await TestDevice.signedIn();
    expect(await third.ask({ type: 'publish', invite })).toBe('ok');
    guest.send({ type: 'find', id: 1, invite });
    expect(await guest.next()).toEqual({ type: 'found', id: 1, host: third.id });
  });

  it('stop working when the device showing them reconnects', async () => {
    const { host, guest, invite } = await published();
    await host.reconnect();
    expect(await guest.ask({ type: 'find', invite })).toBe('invite_invalid');
  });

  it('are free for others once the device showing them reconnects', async () => {
    const { host, guest, invite } = await published();
    await host.reconnect();
    await vi.waitFor(async () => expect(await guest.ask({ type: 'publish', invite })).toBe('ok'));
    // The first device no longer has a say in it.
    await host.reconnect();
    const third = await TestDevice.signedIn();
    third.send({ type: 'find', id: 9, invite });
    expect(await third.next()).toEqual({ type: 'found', id: 9, host: guest.id });
  });

  it('stay with the device that has them now when an earlier one reconnects', async () => {
    const { host, guest, invite } = await published();
    // The first device still has it on its list, but the directory has given it to another.
    await runInDurableObject(testEnv.CODES.getByName(invite), (_object, { storage }) => {
      storage.sql.exec(`UPDATE published SET device = ?`, guest.id);
    });
    await host.reconnect();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await guest.ask({ type: 'publish', invite })).toBe('invite_taken');
  });

  it("aren't used up when they are typed on the device showing them", async () => {
    const { host, guest, invite } = await published();
    expect(await host.ask({ type: 'find', invite })).toBe('invite_invalid');
    guest.send({ type: 'find', id: 9, invite });
    expect(await guest.next()).toEqual({ type: 'found', id: 9, host: host.id });
  });

  it("aren't used up by a device that has no room for another peer", async () => {
    const { host, guest, invite } = await published();
    const full = await TestDevice.signedIn();
    await fillPeers(full);
    expect(await full.ask({ type: 'find', invite })).toBe('too_many_peers');
    guest.send({ type: 'find', id: 9, invite });
    expect(await guest.next()).toEqual({ type: 'found', id: 9, host: host.id });
  });

  it('can be used again by a device whose unfinished pairings have expired', async () => {
    const { host, guest, invite } = await published();
    await fillPeers(guest);
    await runInDurableObject(testEnv.DEVICES.getByName(guest.id), (_object, { storage }) => {
      storage.sql.exec(`UPDATE peers SET expires_at = ?`, Date.now() - 1);
    });
    guest.send({ type: 'find', id: 9, invite });
    expect(await guest.next()).toEqual({ type: 'found', id: 9, host: host.id });
  });

  it('leave no half pairing when two lead to more devices than there is room for', async () => {
    const guest = await TestDevice.signedIn();
    await fillPeers(guest, 1);
    const codes = [await published(), await published()];
    codes.forEach(({ invite }, id) => {
      guest.send({ type: 'find', id, invite });
    });
    const answers = [await guest.next(), await guest.next()];
    expect(answers.map(({ type }) => type).sort()).toEqual(['error', 'found']);
    const refused = codes[answers[0]?.type === 'error' ? idOf(answers[0]) : idOf(answers[1])];
    expect(await refused?.host.next()).toMatchObject({ type: 'joined', peer: guest.id });
    expect(await refused?.host.next()).toEqual({ type: 'unpaired', peer: guest.id });
  });

  it("can't be tried without end, even by letting the relay sleep", async () => {
    const { guest, invite } = await published();
    for (let count = 0; count < MAX_FINDS; count++) {
      expect(await guest.ask({ type: 'find', invite: randomId() })).toBe('invite_invalid');
    }
    await evictDurableObject(testEnv.DEVICES.getByName(guest.id));
    expect(await guest.ask({ type: 'find', invite })).toBe('too_many_finds');
    expect(await guest.ask({ type: 'invite', invite: randomId() })).toBe('ok');
  });

  it("can't be used with join, which has no such limit", async () => {
    const { host, guest, invite } = await published();
    expect(await guest.ask({ type: 'join', host: host.id, invite })).toBe('invite_invalid');
    guest.send({ type: 'find', id: 9, invite });
    expect(await guest.next()).toEqual({ type: 'found', id: 9, host: host.id });
  });

  it('keep working when the same device publishes one twice', async () => {
    const { host, guest, invite } = await published();
    expect(await host.ask({ type: 'publish', invite })).toBe('invite_taken');
    expect(await guest.ask({ type: 'find', invite })).toBe('found');
  });

  it('get an answer even when Cloudflare fails', async () => {
    const failing = vi.spyOn(CodeObject.prototype, 'publish').mockRejectedValue(new Error('gone'));
    const host = await TestDevice.signedIn();
    for (let count = 0; count < 6; count++) {
      expect(await host.ask({ type: 'publish', invite: randomId() })).toBe('invite_taken');
    }
    failing.mockRestore();
    expect(await host.ask({ type: 'publish', invite: randomId() })).toBe('ok');
  });

  it('leave nothing behind', async () => {
    const { invite } = await published();
    const code = testEnv.CODES.getByName(invite);
    const tables = () =>
      runInDurableObject(code, (_object, { storage }) =>
        storage.sql.exec(`SELECT name FROM sqlite_master WHERE name = 'published'`).toArray(),
      );
    expect(await tables()).toHaveLength(1);
    expect(await runDurableObjectAlarm(code)).toBe(true);
    expect(await tables()).toEqual([]);
  });

  it('store nothing when a made-up one is tried', async () => {
    const guest = await TestDevice.signedIn();
    const invite = randomId();
    await guest.ask({ type: 'find', invite });
    const tables = await runInDurableObject(
      testEnv.CODES.getByName(invite),
      (_object, { storage }) =>
        storage.sql.exec(`SELECT name FROM sqlite_master WHERE name = 'published'`).toArray(),
    );
    expect(tables).toEqual([]);
  });
});

describe('messages', () => {
  it('refuses a stranger, even one that adds the device to its own list', async () => {
    const { host } = await paired();
    const stranger = await TestDevice.signedIn();
    expect(await stranger.ask({ type: 'confirm', peer: host.id })).toBe('not_paired');
    expect(await stranger.ask({ type: 'send', to: host.id, payload })).toBe('not_paired');
  });

  it('says when the other device is offline', async () => {
    const { host, guest } = await paired();
    host.close();
    await vi.waitFor(async () => {
      expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('offline');
    });
  });

  it('delivers many messages in order', async () => {
    const { host, guest } = await paired();
    const sent = Array.from({ length: 100 }, (_, index) => toBase64Url(Uint8Array.of(index)));
    sent.forEach((each, id) => {
      guest.send({ type: 'send', id, to: host.id, payload: each });
    });
    const received = await Promise.all(sent.map(() => host.next()));
    expect(received.map((frame) => frame.type === 'message' && frame.payload)).toEqual(sent);
  });

  it('carries the largest message', async () => {
    const { host, guest } = await paired();
    const largest = toBase64Url(new Uint8Array(MAX_PAYLOAD_BYTES));
    expect(await guest.ask({ type: 'send', to: host.id, payload: largest })).toBe('ok');
    expect(await host.next()).toMatchObject({ type: 'message', payload: largest });
  });

  it('still knows a device and its peers after sleeping', async () => {
    const { host, guest } = await paired();
    const { DEVICES } = testEnv;
    await evictDurableObject(DEVICES.getByName(host.id));
    await evictDurableObject(DEVICES.getByName(guest.id));
    expect(await guest.ask({ type: 'send', to: host.id, payload })).toBe('ok');
    expect(await host.next()).toEqual({ type: 'message', from: guest.id, payload });
  });
});

describe('abuse', () => {
  it('limits new connections from one address, and only from that one', async () => {
    const attempt = (address: string) => connect(`${SUBPROTOCOL}, ${randomId()}`, address);
    const statuses: number[] = [];
    for (let count = 0; count < 150; count++) {
      // An attacker with IPv6 can use a new address each time, all from the same block.
      statuses.push((await attempt(`2001:db8:1:2::${count.toString(16)}`)).status);
    }
    expect(statuses.slice(0, 100).every((status) => status === 101)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect((await attempt('2001:db8:1:3::1')).status).toBe(101);
  });

  it('limits new connections from one large IPv6 network', async () => {
    const asked: string[] = [];
    const full: RateLimit = {
      limit: async ({ key }) => {
        asked.push(key);
        return { success: false };
      },
    };
    const env = { ...testEnv, CONNECTIONS_PER_NETWORK: full };
    const refused = await connect(`${SUBPROTOCOL}, ${randomId()}`, '2001:db8:5:1::1', env);
    expect([refused.status, asked]).toEqual([429, ['2001:db8:5']]);
  });

  it('refuses a sign-in that comes too late', async () => {
    const device = await TestDevice.open();
    vi.useFakeTimers({ now: Date.now() + AUTH_TIMEOUT_MS, toFake: ['Date'] });
    await device.signIn();
    expect(await device.closed).toBe(CloseCode.authFailed);
  });

  it('lets the relay sleep while a connection waits to sign in', async () => {
    const device = await TestDevice.open();
    // This only finishes once nothing keeps the object awake.
    await evictDurableObject(testEnv.DEVICES.getByName(device.id));
    await device.signIn();
    expect(await device.next()).toEqual({ type: 'ready' });
  });

  it.each(['{', '{"type":"message"}', new ArrayBuffer(8), 'x'.repeat(100_000)])(
    'closes a connection that sends something invalid',
    async (data) => {
      const device = await TestDevice.signedIn();
      device.raw(data);
      expect(await device.closed).toBe(CloseCode.badFrame);
    },
  );

  it('closes a connection that sends too fast', async () => {
    const device = await TestDevice.signedIn();
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    for (let id = 0; id <= RATE_LIMIT.burst; id++) {
      device.send({ type: 'unpair', id, peer: randomId() });
    }
    expect(await device.closed).toBe(CloseCode.rateLimited);
  });
});
