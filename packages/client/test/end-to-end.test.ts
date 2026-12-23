import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createIdentity,
  DeviceLink,
  exportIdentity,
  type Identity,
  importIdentity,
  type PeerStore,
} from '../src/index.js';
import { startNode, startWorker, type TestRelay } from './relays.js';
import { text } from './simulated-relay.js';

/**
 * Cloudflare's local server sometimes takes 5 seconds to accept a connection. Less than the client's own
 * 15-second timeouts, so a device that is left waiting still fails the test.
 */
const TEST_TIMEOUT_MS = 10_000;

let relay: TestRelay;
const open: DeviceLink[] = [];

afterEach(() => {
  for (const link of open.splice(0)) link.close();
});

/** A device with its own saved identity and pairings, which can restart. */
class Device {
  readonly received: string[] = [];
  readonly paired: string[] = [];
  readonly unpaired: string[] = [];
  readonly secrets = new Map<string, Uint8Array<ArrayBuffer>>();
  link!: DeviceLink;
  /** Runs before a pairing is saved, so tests can slow it down or make it fail. */
  beforeSaving: () => Promise<void> = async () => undefined;
  /** Runs before a pairing is deleted. */
  beforeDeleting: () => Promise<void> = async () => undefined;
  /** Runs when someone uses this device's code. */
  codeUsed: (peer: string) => void = () => undefined;

  private constructor(readonly identity: Identity) {}

  static async start(identity?: Identity): Promise<Device> {
    const device = new Device(identity ?? (await createIdentity()));
    await device.connect();
    return device;
  }

  get id(): string {
    return this.identity.deviceId;
  }

  async connect(): Promise<void> {
    const peers: PeerStore = {
      get: async (peer) => this.secrets.get(peer),
      set: async (peer, secret) => {
        await this.beforeSaving();
        this.secrets.set(peer, secret);
      },
      delete: async (peer) => {
        await this.beforeDeleting();
        this.secrets.delete(peer);
      },
    };
    this.link = await DeviceLink.connect({
      identity: this.identity,
      relayUrl: relay.url,
      peers,
      onMessage: async (_peer, message) => {
        this.received.push(new TextDecoder().decode(message));
      },
      onCodeUsed: (peer) => this.codeUsed(peer),
      onPaired: (peer) => this.paired.push(peer),
      onUnpaired: (peer) => this.unpaired.push(peer),
    });
    open.push(this.link);
  }
}

async function pairedDevices() {
  const mac = await Device.start();
  const phone = await Device.start();
  await phone.link.pair(await mac.link.createPairingCode());
  return { mac, phone };
}

describe.each([
  ['Cloudflare', startWorker],
  ['Docker', startNode],
] as const)('on the %s relay', { timeout: TEST_TIMEOUT_MS }, (_name, start) => {
  beforeAll(async () => {
    relay = await start();
  }, 60_000);

  afterAll(() => relay?.stop());

  describe('two devices through a real relay', () => {
    it('pair with a code, then exchange messages', async () => {
      const { mac, phone } = await pairedDevices();
      expect([mac.paired, phone.paired]).toEqual([[phone.id], [mac.id]]);
      await phone.link.send(mac.id, text('hello mac'));
      await mac.link.send(phone.id, text('hello phone'));
      expect([mac.received, phone.received]).toEqual([['hello mac'], ['hello phone']]);
    });

    it('pair with a typed code, then exchange messages', async () => {
      const mac = await Device.start();
      const phone = await Device.start();
      const code = await mac.link.createTypedCode();
      expect(await phone.link.pair(code.toLowerCase().replace('-', ' '))).toBe(mac.id);
      expect([mac.paired, phone.paired]).toEqual([[phone.id], [mac.id]]);
      await phone.link.send(mac.id, text('hello mac'));
      await mac.link.send(phone.id, text('hello phone'));
      expect([mac.received, phone.received]).toEqual([['hello mac'], ['hello phone']]);
    });

    it('stay paired after both restart', async () => {
      const { mac, phone } = await pairedDevices();
      mac.link.close();
      phone.link.close();
      await Promise.all([mac.connect(), phone.connect()]);
      await phone.link.send(mac.id, text('back again'));
      expect(mac.received).toEqual(['back again']);
    });

    it('send more than the rate limit allows at once without being cut off', async () => {
      const { mac, phone } = await pairedDevices();
      const sent = Array.from({ length: 300 }, (_, index) => `${index}`);
      await Promise.all(sent.map((each) => phone.link.send(mac.id, text(each))));
      expect(mac.received).toEqual(sent);
    }, 30_000);

    it('say when the other one is offline', async () => {
      const { mac, phone } = await pairedDevices();
      mac.link.close();
      await vi.waitFor(() =>
        expect(phone.link.send(mac.id, text('anyone?'))).rejects.toMatchObject({ code: 'offline' }),
      );
    });

    it('forget each other when one unpairs', async () => {
      const { mac, phone } = await pairedDevices();
      await phone.link.unpair(mac.id);
      await vi.waitFor(() => expect(mac.unpaired).toEqual([phone.id]));
      expect([mac.secrets.size, phone.secrets.size]).toEqual([0, 0]);
      await expect(mac.link.send(phone.id, text('hello?'))).rejects.toMatchObject({
        code: 'not_paired',
      });
    });
  });

  describe('pairing that goes wrong', () => {
    it('leaves neither device paired', async () => {
      const [mac, phone] = await Promise.all([Device.start(), Device.start()]);
      phone.beforeSaving = () => Promise.reject(new Error('storage is full'));
      await expect(phone.link.pair(await mac.link.createPairingCode())).rejects.toThrow('storage');
      await vi.waitFor(() => expect(mac.unpaired).toEqual([phone.id]));
      expect([mac.secrets.size, phone.secrets.size]).toEqual([0, 0]);
    });

    it('can be tried again with a new code', async () => {
      const { mac, phone } = await pairedDevices();
      phone.beforeSaving = () => Promise.reject(new Error('storage is full'));
      await expect(phone.link.pair(await mac.link.createPairingCode())).rejects.toThrow('storage');
      phone.beforeSaving = async () => undefined;
      await vi.waitFor(() => expect(mac.unpaired).toEqual([phone.id]));
      await phone.link.pair(await mac.link.createPairingCode());
      await phone.link.send(mac.id, text('working again'));
      expect(mac.received).toEqual(['working again']);
    });

    it('leaves nothing behind when a device unpairs halfway', async () => {
      const [mac, phone] = await Promise.all([Device.start(), Device.start()]);
      const saving = Promise.withResolvers<void>();
      mac.beforeSaving = async () => {
        saving.resolve();
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      const pairing = phone.link.pair(await mac.link.createPairingCode());
      const failed = expect(pairing).rejects.toMatchObject({ code: 'not_paired' });
      await saving.promise;
      await mac.link.unpair(phone.id);
      await failed;
      expect([mac.secrets.size, phone.secrets.size]).toEqual([0, 0]);
      expect(mac.paired).toEqual([]);
    });
  });

  describe.each(['createPairingCode', 'createTypedCode'] as const)('a used %s', (create) => {
    it('says which device used it', async () => {
      const [mac, phone] = await Promise.all([Device.start(), Device.start()]);
      const used: string[] = [];
      mac.codeUsed = (peer) => used.push(peer);
      await phone.link.pair(await mac.link[create]());
      expect(used).toEqual([phone.id]);
    });

    // From the moment the code is used until the pairing is saved, a few milliseconds later.
    it.each([0, 1, 2, 3, 4, 6, 8, 12, 20])(
      'lets nobody in once pairing is cancelled, %d ms later',
      async (delay) => {
        const [mac, stranger] = await Promise.all([Device.start(), Device.start()]);
        mac.beforeSaving = () => new Promise((resolve) => setTimeout(resolve, 10));
        const cancelled = new Promise<boolean>((resolve) => {
          mac.codeUsed = () =>
            setTimeout(async () => {
              const tooLate = mac.paired.length > 0;
              if (!tooLate) await mac.link.cancelPairing();
              resolve(!tooLate);
            }, delay);
        });
        const pairing = stranger.link.pair(await mac.link[create]()).then(
          () => 'paired',
          () => 'refused',
        );
        if (!(await cancelled)) return;
        expect(await pairing).toBe('refused');
        expect([mac.paired, mac.secrets.size, stranger.secrets.size]).toEqual([[], 0, 0]);
        await expect(mac.link.send(stranger.id, text('hello?'))).rejects.toMatchObject({
          code: 'not_paired',
        });
      },
    );

    it('can be followed by a new one after cancelling', async () => {
      const [mac, stranger, phone] = await Promise.all([
        Device.start(),
        Device.start(),
        Device.start(),
      ]);
      const cancelled = new Promise<void>((resolve) => {
        mac.codeUsed = () => resolve(mac.link.cancelPairing());
      });
      const refused = expect(stranger.link.pair(await mac.link[create]())).rejects.toThrow();
      await cancelled;
      mac.codeUsed = () => undefined;
      await phone.link.pair(await mac.link[create]());
      await refused;
      expect(mac.paired).toEqual([phone.id]);
    });
  });

  it.each(['unpair', 'cancelPairing'] as const)(
    'a device can use a new code while %s still forgets it',
    async (end) => {
      const { mac, phone } = await pairedDevices();
      if (end === 'cancelPairing') {
        // Pairing again, and given up on.
        const used = new Promise<void>((resolve) => {
          mac.codeUsed = () => resolve();
        });
        mac.beforeSaving = () => new Promise((resolve) => setTimeout(resolve, 20));
        phone.link.pair(await mac.link.createPairingCode()).catch(() => undefined);
        await used;
      }
      mac.beforeDeleting = () => new Promise((resolve) => setTimeout(resolve, 200));
      const ended = mac.link[end](phone.id);
      await phone.link.pair(await mac.link.createPairingCode());
      await ended;
      await phone.link.send(mac.id, text('paired anew'));
      expect(mac.received).toEqual(['paired anew']);
    },
  );

  describe('a pairing code', () => {
    it('works once', async () => {
      const [mac, phone, thief] = await Promise.all([
        Device.start(),
        Device.start(),
        Device.start(),
      ]);
      const code = await mac.link.createPairingCode();
      await phone.link.pair(code);
      await expect(thief.link.pair(code)).rejects.toMatchObject({ code: 'invite_invalid' });
      expect(mac.paired).toEqual([phone.id]);
    });

    it.each(['', 'https://tippi.dev', 'tippi://pair?v=1', 'tippi://pair?v=2&relay=wss://x&host=y'])(
      'is refused when it reads %j',
      async (code) => {
        const phone = await Device.start();
        await expect(phone.link.pair(code)).rejects.toMatchObject({ code: 'pairing_code_invalid' });
      },
    );

    it('that is typed wrong fails at once, and is used up', async () => {
      const mac = await Device.start();
      const phone = await Device.start();
      const code = await mac.link.createTypedCode();
      const wrong = code.slice(0, -1) + (code.endsWith('0') ? '1' : '0');
      await expect(phone.link.pair(wrong)).rejects.toMatchObject({ code: 'pairing_code_wrong' });
      await vi.waitFor(() => expect(mac.unpaired).toEqual([phone.id]));
      await expect(phone.link.pair(code)).rejects.toMatchObject({ code: 'invite_invalid' });
      expect([mac.secrets.size, phone.secrets.size]).toEqual([0, 0]);
      expect([mac.paired, phone.paired]).toEqual([[], []]);
      expect(await phone.link.pair(await mac.link.createTypedCode())).toBe(mac.id);
    });

    it.each(['createPairingCode', 'createTypedCode'] as const)(
      'from %s leads nowhere once it is withdrawn, and the next one works',
      async (create) => {
        const [mac, phone, stranger] = await Promise.all([
          Device.start(),
          Device.start(),
          Device.start(),
        ]);
        const withdrawn = await mac.link[create]();
        mac.link.withdrawCodes();
        const refused = expect(stranger.link.pair(withdrawn)).rejects.toMatchObject({
          code: 'closed',
        });
        // Started later and just as long, so by its end the stranger would have been let in.
        await phone.link.pair(await mac.link[create]());
        await phone.link.send(mac.id, text('hello mac'));
        expect(mac.paired).toEqual([phone.id]);
        stranger.link.close();
        await refused;
      },
    );

    it('is refused when it is for another relay', async () => {
      const [mac, phone] = await Promise.all([Device.start(), Device.start()]);
      const params = new URLSearchParams((await mac.link.createPairingCode()).split('?')[1]);
      params.set('relay', 'wss://other.example');
      await expect(phone.link.pair(`tippi://pair?${params}`)).rejects.toMatchObject({
        code: 'different_relay',
      });
    });
  });

  it('keeps the same ID when an identity is saved and restored', async () => {
    const identity = await createIdentity();
    const restored = await importIdentity(await exportIdentity(identity));
    expect(restored.deviceId).toBe(identity.deviceId);
    await Device.start(restored);
  });
});

it('keeps pairings when the Docker relay restarts', async () => {
  relay = await startNode();
  try {
    const { mac, phone } = await pairedDevices();
    await relay.restart?.();
    await Promise.all([mac.connect(), phone.connect()]);
    await phone.link.send(mac.id, text('still here'));
    expect(mac.received).toEqual(['still here']);
  } finally {
    for (const link of open.splice(0)) link.close();
    await relay.stop();
  }
});

it('refuses a saved identity whose keys were mixed up', async () => {
  const [one, two] = await Promise.all(
    [createIdentity(), createIdentity()].map(async (each) =>
      JSON.parse(await exportIdentity(await each)),
    ),
  );
  const mixed = JSON.stringify({ privateKey: one.privateKey, publicKey: two.publicKey });
  await expect(importIdentity(mixed)).rejects.toThrow('belong together');
  await expect(importIdentity('{}')).rejects.toThrow('Not a saved identity');
});

it('gives up on a relay that stops answering', async () => {
  const silent = await startWorker(new URL('./silent-relay.jsonc', import.meta.url));
  try {
    const link = await DeviceLink.connect({
      identity: await createIdentity(),
      relayUrl: silent.url,
      peers: {
        get: async () => undefined,
        set: async () => undefined,
        delete: async () => undefined,
      },
      onMessage: async () => undefined,
    });
    open.push(link);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const asked = expect(link.createPairingCode()).rejects.toMatchObject({ code: 'timeout' });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0), { interval: 1 });
    vi.advanceTimersByTime(15_000);
    await asked;
  } finally {
    vi.useRealTimers();
    await silent.stop();
  }
});

it('refuses an unencrypted connection to a remote relay', async () => {
  const peers: PeerStore = {
    get: async () => undefined,
    set: async () => undefined,
    delete: async () => undefined,
  };
  const options = { identity: await createIdentity(), relayUrl: 'ws://relay.example', peers };
  await expect(
    DeviceLink.connect({ ...options, onMessage: async () => undefined }),
  ).rejects.toThrow('wss://');
});
