import { fromBase64Url, INVITE_TTL_MS, toBase64Url } from '@tippi/relay-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCode } from '../src/cpace.js';
import { decodeEnvelope, encodeEnvelope, Kind } from '../src/envelope.js';
import { Purpose } from '../src/handshake.js';
import { createIdentity, DeviceLink } from '../src/index.js';
import { parsePairingCode } from '../src/pairing-code.js';
import { PeerLink } from '../src/peer-link.js';
import { parseTypedCode } from '../src/typed-code.js';
import { relayThat } from './pretend-relay.js';
import { text } from './simulated-relay.js';

type Bytes = Uint8Array<ArrayBuffer>;

/** Holds something up until the test lets it go on. */
class Gate {
  readonly #reached = Promise.withResolvers<void>();
  readonly #opened = Promise.withResolvers<void>();
  readonly reached = this.#reached.promise;
  readonly open = this.#opened.resolve;
  pass = (): Promise<void> => {
    this.#reached.resolve();
    return this.#opened.promise;
  };
}

/** Runs before a typed code is answered, which is otherwise over too fast to interrupt. */
let beforeAnswer: () => Promise<void>;
vi.mock('../src/cpace.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/cpace.js')>();
  const answerCode: typeof real.answerCode = async (...args) => {
    await beforeAnswer();
    return real.answerCode(...args);
  };
  return { ...real, answerCode };
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

/** A computer showing codes, and a phone that reaches it through a relay the test controls. */
async function start() {
  const [mac, phone] = await Promise.all([createIdentity(), createIdentity()]);
  const secrets = new Map<string, Bytes>();
  const received: string[] = [];
  const paired: string[] = [];
  const used: string[] = [];
  /** What the app was told, in order. */
  const told: string[] = [];
  let closed = false;
  /** Every secret the computer ever saved. */
  const saved: Bytes[] = [];
  const hold = {
    saving: async () => {},
    deleting: async () => {},
    /** Runs in the app when a code is used. */
    used: () => {},
    /** Runs before the relay agrees to a new code. */
    code: async () => {},
  };
  let tell: (frame: object) => void = () => {};
  let hangUp = () => {};
  /** The kind of each message the computer sent the phone. */
  const answers: number[] = [];

  const frames = relayThat((frame, tellMac, end) => {
    tell = tellMac;
    hangUp = end;
    if (frame.type === 'send') {
      const bytes = fromBase64Url(String(frame.payload));
      answers.push(decodeEnvelope(bytes)?.kind ?? -1);
      phoneLink.receive(bytes);
    }
    const making = frame.type === 'invite' || frame.type === 'publish';
    if (!making) return tellMac({ type: 'ok', id: frame.id });
    lastInvite = String(frame.invite);
    void hold.code().then(() => tellMac({ type: 'ok', id: frame.id }));
  });
  let lastInvite = '';

  const link = await DeviceLink.connect({
    identity: mac,
    relayUrl: 'wss://relay.example.com',
    peers: {
      get: async (peer) => secrets.get(peer),
      set: async (peer, secret) => {
        saved.push(secret);
        await hold.saving();
        secrets.set(peer, secret);
      },
      delete: async (peer) => {
        await hold.deleting();
        secrets.delete(peer);
      },
    },
    onMessage: async (_peer, message) => void received.push(new TextDecoder().decode(message)),
    onPaired: (peer) => {
      told.push('paired');
      paired.push(peer);
    },
    onUnpaired: () => told.push('unpaired'),
    onCodeUsed: (peer) => {
      told.push('used');
      used.push(peer);
      hold.used();
    },
    onClosed: () => {
      closed = true;
    },
  });
  // So that there is a relay to speak for before the first code.
  await link.unpair(phone.deviceId);

  let pairingSecret: Bytes | undefined;
  let isHeld: ((bytes: Uint8Array) => boolean) | undefined;
  const send = (bytes: Uint8Array, from = phone.deviceId) =>
    tell({ type: 'message', from, payload: toBase64Url(bytes) });
  const newPhoneLink = () =>
    new PeerLink({
      identity: phone,
      peer: mac.deviceId,
      transmit: async (bytes) => void (isHeld?.(bytes) || send(bytes)),
      sharedSecret: async (purpose) => (purpose === Purpose.pairing ? pairingSecret : saved.at(-1)),
      onPairing: async () => {},
      onMessage: async () => {},
    });
  let phoneLink = newPhoneLink();

  return {
    link,
    secrets,
    received,
    paired,
    used,
    told,
    isClosed: () => closed,
    hold,
    frames,
    answers,
    phone: phone.deviceId,
    hangUp: () => hangUp(),
    unpairedByPhone: (peer = phone.deviceId) => tell({ type: 'unpaired', peer }),
    join: (invite = lastInvite, peer = phone.deviceId) => tell({ type: 'joined', peer, invite }),
    /** Holds back the phone's messages of this kind. Call the result to send them. */
    holdBack(kind: number): () => void {
      const back: Uint8Array[] = [];
      isHeld = (bytes) =>
        decodeEnvelope(new Uint8Array(bytes))?.kind === kind && !!back.push(bytes);
      return () => {
        isHeld = undefined;
        for (const bytes of back) send(bytes);
      };
    },
    /** Scans a code the relay says this phone used, and starts pairing. */
    scan(code: string): Promise<string> {
      pairingSecret = parsePairingCode(code)?.secret;
      phoneLink = newPhoneLink();
      return phoneLink.connect(Purpose.pairing).then(
        () => 'paired',
        () => 'refused',
      );
    },
    /** Sends the right guess at a typed code. */
    async guess(typed: string, from = phone.deviceId): Promise<void> {
      const code = parseTypedCode(typed);
      if (!code) throw new Error('Not a typed code');
      const sessionId = crypto.getRandomValues(new Uint8Array(16));
      const context = { code, typing: from, showing: mac.deviceId, sessionId };
      const { start: body } = await startCode(context);
      send(encodeEnvelope({ kind: Kind.codeStart, sessionId, body }), from);
    },
    /** Sends a message in a new session, as a phone that thinks it is paired would. */
    sendMessage(message: string): Promise<void> {
      phoneLink = newPhoneLink();
      return phoneLink.send(text(message));
    },
  };
}

type Setup = Awaited<ReturnType<typeof start>>;

/** Pairs up to the moment the computer saves the secret, and stops there. */
async function saving(setup: Setup): Promise<Gate> {
  const gate = new Gate();
  setup.hold.saving = gate.pass;
  const code = await setup.link.createPairingCode();
  setup.join();
  void setup.scan(code);
  await gate.reached;
  return gate;
}

async function pair(setup: Setup): Promise<void> {
  const code = await setup.link.createPairingCode();
  setup.join();
  expect(await setup.scan(code)).toBe('paired');
  expect(setup.secrets.has(setup.phone)).toBe(true);
}

beforeEach(() => {
  beforeAnswer = async () => {};
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('cancelling while a pairing is saved', () => {
  it.each([
    ['its code is still valid', 0],
    ['its code has expired', INVITE_TTL_MS],
  ])('waits for it, and leaves nothing, when %s', async (_when, later) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const setup = await start();
    const gate = await saving(setup);
    vi.setSystemTime(Date.now() + later);
    let done = false;
    const cancelled = setup.link.cancelPairing().then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    gate.open();
    await cancelled;
    expect([setup.secrets.size, setup.paired]).toEqual([0, []]);
  });

  it('also waits when the other device has already unpaired', async () => {
    const setup = await start();
    const gate = await saving(setup);
    setup.unpairedByPhone();
    const cancelled = setup.link.cancelPairing().then(() => setup.secrets.size);
    gate.open();
    expect(await cancelled).toBe(0);
    await settle();
    expect(setup.secrets.size).toBe(0);
  });

  it('leaves nothing when the connection drops first', async () => {
    const setup = await start();
    const gate = await saving(setup);
    setup.hangUp();
    let outcome = 'waiting';
    const cancelled = setup.link.cancelPairing().catch((error) => {
      outcome = error.code;
    });
    await settle();
    expect(outcome).toBe('waiting');
    gate.open();
    await cancelled;
    expect(outcome).toBe('closed');
    expect([setup.secrets.size, setup.paired]).toEqual([0, []]);
  });
});

it('a pairing that is saved after the connection dropped is not kept', async () => {
  const setup = await start();
  const gate = await saving(setup);
  setup.hangUp();
  gate.open();
  await settle();
  expect([setup.secrets.size, setup.paired]).toEqual([0, []]);
  await expect(setup.link.cancelPairing()).resolves.toBeUndefined();
});

it('cancelling waits for a device that was already being forgotten', async () => {
  const setup = await start();
  await pair(setup);
  const deleting = new Gate();
  setup.hold.deleting = deleting.pass;
  setup.unpairedByPhone();
  await deleting.reached;
  const cancelled = setup.link.cancelPairing().then(() => setup.secrets.size);
  await settle();
  deleting.open();
  expect(await cancelled).toBe(0);
});

it('cancelling still ends every pairing, and tells the relay, when deleting one fails', async () => {
  const setup = await start();
  const other = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const failing = new Gate();
  setup.hold.deleting = async () => {
    await failing.pass();
    throw new Error('storage is locked');
  };
  setup.unpairedByPhone(other);
  await setup.link.createPairingCode();
  setup.join();
  const deleting = new Gate();
  setup.hold.deleting = deleting.pass;
  const asked = setup.frames.length;
  let failed = false;
  const cancelled = setup.link.cancelPairing().catch(() => {
    failed = true;
  });
  failing.open();
  await settle();
  expect(failed).toBe(false);
  expect(setup.frames.slice(asked)).toMatchObject([{ type: 'unpair', peer: setup.phone }]);
  deleting.open();
  await cancelled;
  expect(failed).toBe(true);
});

it('a cancelled code stays dead when the clock is set back', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const setup = await start();
  const now = Date.now();
  const scan = await setup.link.createPairingCode();
  setup.join();
  const other = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const typed = await setup.link.createTypedCode();
  setup.join(undefined, other);
  vi.setSystemTime(now + INVITE_TTL_MS);
  await setup.link.cancelPairing();
  vi.setSystemTime(now);
  void setup.scan(scan);
  await setup.guess(typed, other);
  await settle();
  expect(setup.answers).toEqual([]);
});

describe('what a relay says about a device that is being forgotten', () => {
  it('is dropped once the connection has ended', async () => {
    const setup = await start();
    await pair(setup);
    const deleting = new Gate();
    setup.hold.deleting = deleting.pass;
    const ended = setup.link.unpair(setup.phone).catch(() => undefined);
    await setup.link.createPairingCode();
    setup.join();
    const used = setup.used.length;
    setup.hangUp();
    deleting.open();
    await ended;
    await settle();
    expect(setup.used).toHaveLength(used);
  });

  it('is passed on in the order it came, also when the app fails at one', async () => {
    const setup = await start();
    await pair(setup);
    const code = await setup.link.createPairingCode();
    const deleting = new Gate();
    setup.hold.deleting = deleting.pass;
    setup.told.length = 0;
    setup.unpairedByPhone();
    setup.join();
    const pairing = setup.scan(code);
    await settle();
    const failure = new Error('a mistake in the app');
    setup.hold.used = () => {
      throw failure;
    };
    const surfaced = new Promise((resolve) => process.once('uncaughtException', resolve));
    const others = process.listeners('uncaughtException').slice(0, -1);
    for (const each of others) process.off('uncaughtException', each);
    deleting.open();
    expect(await surfaced).toBe(failure);
    for (const each of others) process.on('uncaughtException', each);
    expect(await pairing).toBe('paired');
    expect(setup.told).toEqual(['unpaired', 'used', 'paired']);
  });

  it('can’t pile up without end', async () => {
    const setup = await start();
    await pair(setup);
    const deleting = new Gate();
    setup.hold.deleting = deleting.pass;
    const ended = expect(setup.link.unpair(setup.phone)).resolves.toBeUndefined();
    for (let count = 0; count < 200; count++) setup.unpairedByPhone();
    expect(setup.isClosed()).toBe(false);
    setup.unpairedByPhone();
    expect(setup.isClosed()).toBe(true);
    deleting.open();
    await ended;
  });
});

describe('a device that is being forgotten', () => {
  it.each(['cancelPairing', 'unpair'] as const)('can’t start a session during %s', async (end) => {
    const setup = await start();
    const deleting = new Gate();
    if (end === 'unpair') await pair(setup);
    const gate = end === 'cancelPairing' ? await saving(setup) : undefined;
    setup.hold.deleting = deleting.pass;
    const ended = setup.link[end](setup.phone);
    gate?.open();
    await deleting.reached;
    expect(setup.secrets.size).toBe(1);
    setup.sendMessage('still here').catch(() => undefined);
    await expect(setup.link.send(setup.phone, text('secret'))).rejects.toMatchObject({
      code: 'not_paired',
    });
    await settle();
    deleting.open();
    await ended;
    await settle();
    expect([setup.received, setup.secrets.size]).toEqual([[], 0]);
  });

  it('keeps a pairing made afterwards, even when it was unpaired twice', async () => {
    const setup = await start();
    await pair(setup);
    const slow = new Gate();
    let deletes = 0;
    setup.hold.deleting = async () => (deletes++ > 0 ? slow.pass() : undefined);
    const [first, second] = [setup.link.unpair(setup.phone), setup.link.unpair(setup.phone)];
    await first;
    await pair(setup);
    slow.open();
    await second;
    expect(setup.secrets.size).toBe(1);
  });

  it('can pair again with a new code it uses meanwhile', async () => {
    const setup = await start();
    await pair(setup);
    const deleting = new Gate();
    setup.hold.deleting = deleting.pass;
    const ended = setup.link.unpair(setup.phone);
    await deleting.reached;
    const code = await setup.link.createPairingCode();
    setup.join();
    const pairing = setup.scan(code);
    await settle();
    deleting.open();
    await ended;
    expect(await pairing).toBe('paired');
    expect(setup.secrets.size).toBe(1);
  });
});

describe.each(['cancelPairing', 'withdrawCodes'] as const)('%s', (end) => {
  it.each(['createPairingCode', 'createTypedCode'] as const)(
    'also ends a code that %s is still making',
    async (create) => {
      const setup = await start();
      const gate = new Gate();
      setup.hold.code = gate.pass;
      const refused = expect(setup.link[create]()).rejects.toMatchObject({
        code: 'code_withdrawn',
      });
      await gate.reached;
      await setup.link[end]();
      gate.open();
      await refused;

      // Not even started: withdrawn before the relay was asked.
      const asked = setup.frames.length;
      const early = expect(setup.link[create]()).rejects.toMatchObject({ code: 'code_withdrawn' });
      await setup.link[end]();
      await early;
      expect(setup.frames).toHaveLength(asked);
    },
  );

  it('ends codes nobody has used', async () => {
    const setup = await start();
    const scan = await setup.link.createPairingCode();
    await setup.link[end]();
    setup.join();
    void setup.scan(scan);
    const typed = await setup.link.createTypedCode();
    await setup.link[end]();
    setup.join();
    await setup.guess(typed);
    await settle();
    expect(setup.answers).toEqual([]);
  });
});

it('withdrawing codes lets a pairing under way carry on', async () => {
  const setup = await start();
  const code = await setup.link.createPairingCode();
  setup.join();
  setup.link.withdrawCodes();
  expect(await setup.scan(code)).toBe('paired');
  expect(setup.paired).toEqual([setup.phone]);
});

describe('cancelling leaves a paired device alone', () => {
  it('when it had also tried a typed code before', async () => {
    const setup = await start();
    await setup.link.createTypedCode();
    setup.join();
    await pair(setup);
    await setup.link.cancelPairing();
    expect(setup.secrets.size).toBe(1);
  });

  it.each(['createPairingCode', 'createTypedCode'] as const)(
    'when a %s it used without pairing has expired',
    async (create) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const setup = await start();
      await pair(setup);
      await setup.link[create]();
      setup.join();
      vi.setSystemTime(Date.now() + INVITE_TTL_MS);
      await setup.link.cancelPairing();
      expect(setup.secrets.size).toBe(1);
    },
  );
});

it('a handshake that outlasts its code doesn’t pair', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const setup = await start();
  const code = await setup.link.createPairingCode();
  setup.join();
  void setup.scan(code);
  // The computer has answered, so the phone's last message is on its way.
  await vi.waitFor(() => expect(setup.answers).toHaveLength(1), { interval: 0 });
  vi.setSystemTime(Date.now() + INVITE_TTL_MS);
  await settle();
  expect([setup.secrets.size, setup.paired]).toEqual([0, []]);
});

it.each([
  ['', async () => {}],
  [' and was cancelled', (link: DeviceLink) => link.cancelPairing()],
])(
  'an expired code%s doesn’t pair when the relay says the next one was used',
  async (_and, end) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const setup = await start();
    const code = await setup.link.createPairingCode();
    setup.join();
    const finish = setup.holdBack(Kind.finish);
    void setup.scan(code);
    await vi.waitFor(() => expect(setup.answers).toEqual([Kind.reply]), { interval: 0 });
    vi.setSystemTime(Date.now() + INVITE_TTL_MS);
    await end(setup.link);
    await setup.link.createPairingCode();
    setup.join();
    finish();
    await settle();
    expect([setup.secrets.size, setup.paired]).toEqual([0, []]);
    expect(setup.answers).toEqual([Kind.reply]);
  },
);

it('a code used while an earlier one is saved can still be cancelled', async () => {
  const setup = await start();
  const gate = await saving(setup);
  const code = await setup.link.createPairingCode();
  setup.join();
  gate.open();
  await vi.waitFor(() => expect(setup.paired).toHaveLength(1));
  await setup.link.cancelPairing();
  void setup.scan(code);
  await settle();
  expect(setup.secrets.size).toBe(0);
});

it('a cancelled typed code gets no answer when the same device uses the next one', async () => {
  const setup = await start();
  const gate = new Gate();
  beforeAnswer = gate.pass;
  const first = await setup.link.createTypedCode();
  setup.join();
  await setup.guess(first);
  await gate.reached;
  await setup.link.cancelPairing();

  const second = new Gate();
  beforeAnswer = second.pass;
  const next = await setup.link.createTypedCode();
  setup.join();
  await setup.guess(next);
  await second.reached;
  gate.open();
  await settle();
  expect(setup.answers).toEqual([]);
  second.open();
  await vi.waitFor(() => expect(setup.answers).toEqual([Kind.codeAnswer]));
});
