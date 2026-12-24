import { readFileSync } from 'node:fs';
import { fromBase64Url, INVITE_TTL_MS, toBase64Url } from '@tippi/relay-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerCode, type CodeContext, CpaceShare, startCode } from '../src/cpace.js';
import { decodeEnvelope, encodeEnvelope, Kind } from '../src/envelope.js';
import {
  formatTypedCode,
  inviteIdForName,
  newTypedCode,
  parseTypedCode,
} from '../src/typed-code.js';
import { TypedPairing } from '../src/typed-pairing.js';
import { cpace, makeTypedCodeVectors, typedCodeVectorsFile } from './typed-code-vectors.ts';

type Vectors = ReturnType<typeof makeTypedCodeVectors>;
const vectors: Vectors = JSON.parse(readFileSync(typedCodeVectorsFile, 'utf8'));
const { exchange } = vectors;
const hex = (value: string) => Buffer.from(value, 'hex');

afterEach(() => {
  vi.useRealTimers();
});

function bodyOf(text: string) {
  const envelope = decodeEnvelope(fromBase64Url(text));
  if (!envelope) throw new Error('The vector is malformed');
  return envelope.body;
}

it('the published file is what the generator makes', () => {
  expect(vectors).toEqual(makeTypedCodeVectors());
});

describe('a typed code', () => {
  const code = { name: vectors.name, secret: vectors.secret };

  it('is written and found the same way everywhere', async () => {
    expect(formatTypedCode(code)).toBe(vectors.code);
    expect(await inviteIdForName(code.name)).toBe(vectors.inviteId);
  });

  it.each([vectors.code, ...vectors.sameCode])('can be typed as "%s"', (typed) => {
    expect(parseTypedCode(typed)).toEqual(code);
  });

  it.each(vectors.notCodes)('is not "%s"', (typed) => {
    expect(parseTypedCode(typed)).toBeUndefined();
  });

  it('can always be read back, and is new each time', () => {
    const codes = Array.from({ length: 1000 }, newTypedCode);
    for (const each of codes) expect(parseTypedCode(formatTypedCode(each))).toEqual(each);
    expect(new Set(codes.map(formatTypedCode)).size).toBe(1000);
  });

  it('uses every letter equally often', () => {
    const random = vi.spyOn(crypto, 'getRandomValues');
    // Each byte there is, in order, over and over.
    let next = 0;
    random.mockImplementation((bytes) => {
      if (bytes instanceof Uint8Array) for (const at of bytes.keys()) bytes[at] = next++;
      return bytes;
    });
    // As many codes as it takes to go through them five times.
    const codes = Array.from({ length: (5 * 234) / 10 }, newTypedCode);
    random.mockRestore();
    const letters = codes.map(({ name, secret }) => name + secret).join('');
    const counts = Array.from(
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      (each) => letters.split(each).length - 1,
    );
    expect(new Set(counts)).toEqual(new Set([45]));
  });
});

/** From draft-irtf-cfrg-cpace-21, appendix B.3. */
describe("CPace matches the draft's own vectors", () => {
  const inputs = {
    password: Buffer.from('Password'),
    channel: hex('0b415f696e69746961746f720b425f726573706f6e646572'),
    sessionId: hex('7e4b4791d6a8ef019b936c79fb7f2c57'),
  };
  const scalars: [Buffer, Buffer] = [
    hex('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08'),
    hex('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d'),
  ];
  const shares = [
    'd6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157',
    '3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258',
  ];

  it('in the client', async () => {
    const made = await Promise.all(scalars.map((scalar) => CpaceShare.make(inputs, scalar)));
    expect(made.map(({ bytes }) => Buffer.from(bytes).toString('hex'))).toEqual(shares);
  });

  it('in the code that makes our vectors', () => {
    const associated: [Buffer, Buffer] = [Buffer.from('ADa'), Buffer.from('ADb')];
    const { first, second, key } = cpace({ ...inputs, scalars, associated });
    expect([first, second].map((share) => share.toString('hex'))).toEqual(shares);
    expect(key.toString('hex')).toBe(
      'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd' +
        '2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447',
    );
  });
});

describe('an exchange', () => {
  const context: CodeContext = {
    code: { name: vectors.name, secret: vectors.secret },
    typing: vectors.typingDeviceId,
    showing: vectors.showingDeviceId,
    sessionId: fromBase64Url(exchange.sessionId),
  };
  const typingScalar = fromBase64Url(exchange.typingScalar);
  const showingScalar = fromBase64Url(exchange.showingScalar);

  it('matches on both sides', async () => {
    const { start, finish } = await startCode(context, typingScalar);
    expect(toBase64Url(start)).toBe(toBase64Url(bodyOf(exchange.start)));
    const answered = await answerCode(context, start, showingScalar);
    if (!answered) throw new Error('There was no answer');
    expect(toBase64Url(answered.answer)).toBe(toBase64Url(bodyOf(exchange.answer)));
    expect(toBase64Url(answered.secret)).toBe(exchange.sharedSecret);
    expect(await finish(answered.answer)).toEqual(answered.secret);
  });

  it.each(exchange.refusedStarts)('refuses a start when: $why', async ({ envelope }) => {
    expect(await answerCode(context, bodyOf(envelope))).toBeUndefined();
  });

  it.each(exchange.refusedAnswers)('refuses an answer when: $why', async ({ envelope }) => {
    const { finish } = await startCode(context, typingScalar);
    expect(await finish(bodyOf(envelope))).toBeUndefined();
  });

  it.each<[string, Partial<CodeContext>]>([
    ['a different secret', { code: { ...context.code, secret: 'ITPC' } }],
    ['a different name', { code: { ...context.code, name: 'KQOMXV' } }],
    ['the relay naming another device', { showing: vectors.typingDeviceId }],
    ['a different session', { sessionId: new Uint8Array(16) }],
  ])('fails with %s', async (_name, change) => {
    const { start, finish } = await startCode(context);
    const answered = await answerCode({ ...context, ...change }, start);
    expect(answered && (await finish(answered.answer))).toBeUndefined();
  });
});

it('an answer from another exchange is ignored', async () => {
  const code = { name: vectors.name, secret: vectors.secret };
  const [typing, showing] = [vectors.typingDeviceId, vectors.showingDeviceId];
  const sent = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
  const pairing = new TypedPairing({
    deviceId: typing,
    transmit: async (_peer, bytes) => sent.resolve(new Uint8Array(bytes)),
    isTrying: () => true,
    onSecret: () => undefined,
    onFailed: () => undefined,
  });
  const agreed = pairing.agree(showing, code);
  const start = decodeEnvelope(await sent.promise);
  if (!start) throw new Error('No code start was sent');
  const { sessionId } = start;
  const answered = await answerCode({ code, typing, showing, sessionId }, start.body);
  if (!answered) throw new Error('There was no answer');
  const answer = { kind: Kind.codeAnswer, sessionId, body: answered.answer };
  pairing.receive(
    showing,
    encodeEnvelope({ ...answer, sessionId: new Uint8Array(16), body: new Uint8Array(64) }),
  );
  pairing.receive(showing, encodeEnvelope(answer));
  expect(await agreed).toEqual(answered.secret);
});

describe('the device showing a code', () => {
  const code = { name: vectors.name, secret: vectors.secret };
  const typing = vectors.typingDeviceId;

  function showing() {
    const sent: Uint8Array[] = [];
    const secrets: { secret: Uint8Array; expiresAt: number }[] = [];
    const trying = new Map<string, string>();
    const failed: string[] = [];
    const expiresAt = Date.now() + INVITE_TTL_MS;
    const pairing = new TypedPairing({
      deviceId: vectors.showingDeviceId,
      transmit: async (_peer, bytes) => void sent.push(bytes),
      isTrying: (peer, invite) => trying.get(peer) === invite,
      onSecret: (_peer, opened) => void secrets.push(opened),
      onFailed: (peer) => void failed.push(peer),
    });
    let open = true;
    const joined = (peer = typing) => {
      if (!open) return;
      open = false;
      const { inviteId: invite } = vectors;
      trying.set(peer, invite);
      pairing.joined(peer, { invite, code, expiresAt });
    };
    const start = async (secret = code.secret, from = typing) => {
      const sessionId = crypto.getRandomValues(new Uint8Array(16));
      const guess = { name: code.name, secret };
      const { start: body } = await startCode({
        code: guess,
        typing: from,
        showing: vectors.showingDeviceId,
        sessionId,
      });
      pairing.receive(from, encodeEnvelope({ kind: Kind.codeStart, sessionId, body }));
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
    return { sent, secrets, trying, failed, joined, start, settle };
  }

  it('answers one try, even when two come at once', async () => {
    const { sent, secrets, joined, start, settle } = showing();
    joined();
    await Promise.all([start('0000'), start()]);
    await start();
    await settle();
    expect([sent.length, secrets.length]).toEqual([1, 1]);
  });

  it('gives no second try to a relay that says the code was used again', async () => {
    const { sent, joined, start, settle } = showing();
    joined();
    await start('0000');
    joined();
    await start();
    await settle();
    expect(sent.length).toBe(1);
  });

  it("doesn't answer a device that hasn't used the code", async () => {
    const { sent, joined, start, settle } = showing();
    await start();
    joined(vectors.showingDeviceId);
    await start();
    await settle();
    expect(sent).toEqual([]);
  });

  it("doesn't answer a device whose try ends while the answer is worked out", async () => {
    const { sent, secrets, trying, failed, joined, start, settle } = showing();
    joined();
    await start();
    trying.clear();
    await settle();
    expect([sent, secrets, failed]).toEqual([[], [], []]);
  });

  it('lets a device pair only until the code itself expires', async () => {
    const shown = Date.now();
    const { secrets, joined, start, settle } = showing();
    vi.useFakeTimers({ now: shown + 4 * 60_000, toFake: ['Date'] });
    joined();
    await start();
    await settle();
    expect(secrets).toHaveLength(1);
    expect((secrets[0]?.expiresAt ?? 0) - shown).toBeLessThan(5 * 60_000 + 1000);
  });

  it("doesn't answer once the code is too old", async () => {
    const { sent, failed, joined, start, settle } = showing();
    joined();
    vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000, toFake: ['Date'] });
    await start();
    await settle();
    expect(sent).toEqual([]);
    expect(failed).toEqual([typing]);
  });
});
