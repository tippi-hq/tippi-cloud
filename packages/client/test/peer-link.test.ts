import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEADER_BYTES, Kind } from '../src/envelope.js';
import { LinkError } from '../src/errors.js';
import { Purpose } from '../src/handshake.js';
import { MAX_MESSAGE_BYTES } from '../src/peer-link.js';
import { SESSION_MAX_AGE_MS } from '../src/session.js';
import { type Interference, linkedPair, text } from './simulated-relay.js';

const kindOf = (bytes: Uint8Array) => bytes[1];
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Changes the last byte of the first message of one kind. */
function corruptFirst(kind: number): Interference {
  let done = false;
  return (bytes) => {
    if (done || kindOf(bytes) !== kind) return [bytes];
    done = true;
    const changed = bytes.slice();
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    return [changed];
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it('takes nothing more once it has ended, not even a message it is decrypting', async () => {
  for (let steps = 0; steps < 10; steps++) {
    const passedOn = Promise.withResolvers<void>();
    let records = 0;
    const pair = await linkedPair((bytes, from) => {
      if (from === 'a' && kindOf(bytes) === Kind.record && ++records === 2) passedOn.resolve();
      return [bytes];
    });
    await pair.a.link.send(text('before'));
    pair.a.link.send(text('late')).catch(() => undefined);
    await passedOn.promise;
    for (let step = 0; step < steps; step++) await Promise.resolve();
    pair.b.link.dispose(new LinkError('not_paired'));
    const count = pair.b.received.length;
    await settle();
    expect(pair.b.received).toHaveLength(count);
    pair.a.link.dispose(new LinkError('closed'));
  }
});

describe('messages', () => {
  it('go both ways', async () => {
    const { a, b } = await linkedPair();
    await a.link.send(text('hello'));
    await b.link.send(text('hi'));
    expect(b.received).toEqual(['hello']);
    expect(a.received).toEqual(['hi']);
  });

  it('arrive in order when sent at once', async () => {
    const { a, b } = await linkedPair();
    const sent = Array.from({ length: 50 }, (_, index) => `message ${index}`);
    await Promise.all(sent.map((each) => a.link.send(text(each))));
    expect(b.received).toEqual(sent);
  });

  it('work when both devices start at the same moment', async () => {
    const { a, b } = await linkedPair();
    await Promise.all([a.link.send(text('from a')), b.link.send(text('from b'))]);
    expect([a.received, b.received]).toEqual([['from b'], ['from a']]);
  });

  it('work however closely two devices start together', async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const results = await Promise.all(
      Array.from({ length: 200 }, async (_, index) => {
        const { a, b } = await linkedPair();
        const offset = (index % 40) / 10 - 2;
        await Promise.all([
          wait(Math.max(0, offset)).then(() => a.link.send(text('from a'))),
          wait(Math.max(0, -offset)).then(() => b.link.send(text('from b'))),
        ]);
        return [...a.received, ...b.received];
      }),
    );
    expect(results).toEqual(results.map(() => ['from b', 'from a']));
  });

  it('can be sent the moment new keys are agreed', async () => {
    const pair = await linkedPair((bytes, from) => {
      // The answering device sends as soon as it can: right after the finish message reaches it.
      if (from === 'a' && kindOf(bytes) === Kind.finish) {
        for (let turn = 0; turn < 20; turn++) {
          setTimeout(() => void pair.b.link.send(text(`${turn}`)).catch(() => undefined), 0);
        }
      }
      return [bytes];
    });
    await pair.a.link.send(text('first'));
    await vi.waitFor(() => expect(pair.a.received).toHaveLength(20));
  });

  it('can be as large as the limit, and no larger', async () => {
    const { a, b } = await linkedPair();
    await a.link.send(new Uint8Array(MAX_MESSAGE_BYTES));
    expect(b.received[0]?.length).toBe(MAX_MESSAGE_BYTES);
    await expect(a.link.send(new Uint8Array(MAX_MESSAGE_BYTES + 1))).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('get through again after the other device restarts', async () => {
    const pair = await linkedPair();
    await pair.a.link.send(text('before'));
    pair.restart('b');
    await expect(pair.a.link.send(text('lost'))).rejects.toMatchObject({ code: 'session_lost' });
    await pair.a.link.send(text('after'));
    expect(pair.sides.b.received).toEqual(['after']);
  });

  it('are given up at once when the other device restarts and is the first to connect', async () => {
    let isLost = false;
    const pair = await linkedPair((bytes, from) =>
      isLost && from === 'a' && kindOf(bytes) === Kind.record ? [] : [bytes],
    );
    await pair.a.link.send(text('before'));
    isLost = true;
    const lost = expect(pair.a.link.send(text('lost'))).rejects.toMatchObject({
      code: 'session_lost',
    });
    await settle();
    isLost = false;
    pair.restart('b');
    await pair.sides.b.link.send(text('back'));
    await lost;
  });

  it('still count when the other device only renews the keys', async () => {
    const receipts: Uint8Array<ArrayBuffer>[] = [];
    let isHeld = false;
    const { a, b } = await linkedPair((bytes, from) => {
      if (!isHeld || from !== 'b' || kindOf(bytes) !== Kind.record) return [bytes];
      receipts.push(bytes);
      return [];
    });
    await a.link.send(text('before'));
    isHeld = true;
    const sent = a.link.send(text('on its way'));
    await settle();
    isHeld = false;
    vi.useFakeTimers({ now: Date.now() + SESSION_MAX_AGE_MS, toFake: ['Date'] });
    await b.link.send(text('with new keys'));
    for (const bytes of receipts) a.link.receive(bytes);
    await sent;
  });
});

describe('keys', () => {
  it('are renewed after an hour', async () => {
    const sessions = new Set<string>();
    const { a } = await linkedPair((bytes) => {
      if (kindOf(bytes) === Kind.record) sessions.add(bytes.slice(2, HEADER_BYTES).toString());
      return [bytes];
    });
    await a.link.send(text('one'));
    await a.link.send(text('two'));
    expect(sessions.size).toBe(1);
    vi.useFakeTimers({ now: Date.now() + SESSION_MAX_AGE_MS, toFake: ['Date'] });
    await a.link.send(text('three'));
    expect(sessions.size).toBe(2);
  });

  it('leave both devices with the same new secret after pairing', async () => {
    const { a, b } = await linkedPair();
    const before = a.secret;
    await a.link.connect(Purpose.pairing);
    expect(a.secret).toEqual(b.secret);
    expect(a.secret).not.toEqual(before);
  });
});

describe('pairing', () => {
  it('really happens when a session is already being set up', async () => {
    const { a, b } = await linkedPair();
    const before = a.secret;
    await Promise.all([a.link.connect(Purpose.session), a.link.connect(Purpose.pairing)]);
    expect(a.secret).toEqual(b.secret);
    expect(a.secret).not.toEqual(before);
  });

  it('wins over a session the other device keeps trying to start', async () => {
    const pair = await linkedPair((bytes, from) =>
      // One device lost its secret, so the other's session hellos go nowhere.
      from === 'a' && kindOf(bytes) === Kind.hello && bytes[HEADER_BYTES] === Purpose.session
        ? []
        : [bytes],
    );
    const sending = pair.a.link.send(text('stuck until paired'));
    await settle();
    await pair.b.link.connect(Purpose.pairing);
    await sending;
    expect(pair.b.received).toEqual(['stuck until paired']);
  });
});

describe('an attacker who controls the relay', () => {
  it('sees no plaintext', async () => {
    const seen: Uint8Array[] = [];
    const { a } = await linkedPair((bytes) => {
      seen.push(bytes);
      return [bytes];
    });
    await a.link.send(text('a secret worth hiding'));
    const everything = seen.map((bytes) => new TextDecoder('latin1').decode(bytes)).join('');
    expect(everything).not.toContain('secret');
  });

  it('cannot replay messages', async () => {
    const { a, b } = await linkedPair((bytes) =>
      kindOf(bytes) === Kind.record ? [bytes, bytes, bytes] : [bytes],
    );
    await a.link.send(text('pay once'));
    await settle();
    expect(b.received).toEqual(['pay once']);
  });

  it('cannot replay a whole earlier conversation', async () => {
    const recorded: Uint8Array<ArrayBuffer>[] = [];
    const pair = await linkedPair((bytes, from) => {
      if (from === 'a') recorded.push(bytes);
      return [bytes];
    });
    await pair.a.link.send(text('pay once'));
    pair.restart('b');
    for (const bytes of [...recorded]) pair.sides.b.link.receive(bytes);
    await settle();
    expect(pair.sides.b.received).toEqual([]);
  });

  it('cannot change a message', async () => {
    const { a, b } = await linkedPair(corruptFirst(Kind.record));
    void a.link.send(text('changed')).catch(() => undefined);
    await settle();
    expect(b.received).toEqual([]);
    await a.link.send(text('next'));
    expect(b.received).toEqual(['next']);
  });

  it.each(['hello', 'reply', 'finish', 'welcome'] as const)(
    'cannot change the handshake %s',
    async (step) => {
      const { a, b } = await linkedPair(corruptFirst(Kind[step]));
      let connected = false;
      void a.link.connect(Purpose.session).then(
        () => {
          connected = true;
        },
        () => undefined,
      );
      await settle();
      expect(connected).toBe(false);
      expect(b.received).toEqual([]);
    },
  );

  it('cannot use an unknown version or a message too short to be real', async () => {
    const { a, b } = await linkedPair();
    b.link.receive(Uint8Array.of(2, Kind.hello, ...new Uint8Array(1233)));
    b.link.receive(Uint8Array.of(1, Kind.record));
    b.link.receive(new Uint8Array(0));
    await a.link.send(text('still fine'));
    expect(b.received).toEqual(['still fine']);
  });
});

describe('a device with the wrong secret', () => {
  it('cannot connect, although its signature is right', async () => {
    const pair = await linkedPair();
    pair.sides.a.secret = crypto.getRandomValues(new Uint8Array(32));
    let connected = false;
    void pair.a.link.connect(Purpose.session).then(
      () => {
        connected = true;
      },
      () => undefined,
    );
    await settle();
    expect(connected).toBe(false);
  });
});

it('tells the sender only after the app has handled the message', async () => {
  const { a, b } = await linkedPair();
  await a.link.send(text('handled'));
  expect(b.received).toEqual(['handled']);
});
