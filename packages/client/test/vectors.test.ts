import { readFileSync } from 'node:fs';
import { authBytes, deviceIdFor, fromBase64Url, toBase64Url } from '@tippi/relay-protocol';
import { describe, expect, it } from 'vitest';
import { decodeEnvelope, type Envelope, encodeEnvelope, Kind } from '../src/envelope.js';
import { type HandshakeContext, Initiator, type Purpose, Responder } from '../src/handshake.js';
import { type Identity, importIdentity } from '../src/identity.js';
import { formatPairingCode, inviteIdFor, parsePairingCode } from '../src/pairing-code.js';
import { readRecord } from '../src/peer-link.js';
import type { Session } from '../src/session.js';
import { makeVectors, vectorsFile } from './make-vectors.ts';

type Vectors = ReturnType<typeof makeVectors>;
type Handshake = Vectors['handshakes'][number];

const vectors: Vectors = JSON.parse(readFileSync(vectorsFile, 'utf8'));
const { initiator, responder } = vectors;

function identityOf({ seed, publicKey }: Vectors['initiator']): Promise<Identity> {
  const prefix = Uint8Array.from([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32]);
  const privateKey = toBase64Url(Uint8Array.from([...prefix, ...fromBase64Url(seed)]));
  return importIdentity(JSON.stringify({ privateKey, publicKey }));
}

function envelopeOf(text: string): Envelope {
  const envelope = decodeEnvelope(fromBase64Url(text));
  if (!envelope) throw new Error('The vector is malformed');
  return envelope;
}

/** Both sides of a recorded handshake, with its one-time values instead of new ones. */
async function replay(vector: Handshake) {
  const shared = {
    purpose: vector.purpose as Purpose,
    sharedSecret: fromBase64Url(vector.sharedSecret),
  };
  const starting: HandshakeContext = {
    ...shared,
    identity: await identityOf(initiator),
    peer: responder.deviceId,
  };
  const answering: HandshakeContext = {
    ...shared,
    identity: await identityOf(responder),
    peer: initiator.deviceId,
  };
  const seed = fromBase64Url(vector.kemSeed);
  // TypeScript's Web Crypto types don't cover this format yet.
  const format = 'raw-seed' as 'raw';
  const usages = ['decapsulateBits'] as unknown as KeyUsage[];
  const privateKey = await crypto.subtle.importKey(format, seed, 'MLKEM768-X25519', false, usages);
  const keyPair = { publicKey: fromBase64Url(vector.kemPublicKey), privateKey };
  const encapsulated = {
    ciphertext: fromBase64Url(vector.ciphertext),
    secret: fromBase64Url(vector.kemSecret),
  };
  return {
    start: () => new Initiator(starting, keyPair, fromBase64Url(vector.sessionId)),
    answer: () => Responder.answerWith(answering, envelopeOf(vector.hello), encapsulated),
    answering,
  };
}

it('the published file is what the generator makes', () => {
  expect(vectors).toEqual(makeVectors());
});

it.each([initiator, responder])('the device ID $deviceId matches its key', async (device) => {
  expect(await deviceIdFor(fromBase64Url(device.publicKey))).toBe(device.deviceId);
});

it.each(vectors.relaySignIns)('signing in to $relayUrl matches', async (vector) => {
  const { relayUrl, host, nonce, signed, signature } = vector;
  expect(new URL(relayUrl).host).toBe(host);
  const bytes = authBytes(host, initiator.deviceId, nonce);
  expect(toBase64Url(bytes)).toBe(signed);
  const { privateKey } = await identityOf(initiator);
  const ours = await crypto.subtle.sign('Ed25519', privateKey, bytes);
  expect(toBase64Url(new Uint8Array(ours))).toBe(signature);
});

describe('pairing codes', () => {
  const { link, relayUrl, host, secret, inviteId, refused } = vectors.pairingCode;
  const code = { relayUrl, host, secret: fromBase64Url(secret) };

  it('match', async () => {
    expect(formatPairingCode(code)).toBe(link);
    expect(parsePairingCode(link)).toEqual(code);
    expect(await inviteIdFor(code.secret)).toBe(inviteId);
  });

  it.each(refused)('are refused when: $why', ({ link }) => {
    expect(parsePairingCode(link)).toBeUndefined();
  });
});

describe.each(vectors.handshakes)('a handshake with purpose $purpose', (vector) => {
  it('matches on both sides', async () => {
    const { start, answer } = await replay(vector);
    const starting = start();
    const answering = await answer();
    expect(toBase64Url(starting.hello())).toBe(vector.hello);
    expect(toBase64Url(answering.reply)).toBe(vector.reply);
    const finish = await starting.finish(envelopeOf(vector.reply));
    expect(finish && toBase64Url(finish)).toBe(vector.finish);
    const answered = await answering.complete(envelopeOf(vector.finish));
    expect(answered && toBase64Url(answered.welcome)).toBe(vector.welcome);
    const started = await starting.complete(envelopeOf(vector.welcome));
    for (const side of [started, answered]) {
      expect(side && toBase64Url(side.pairSecret)).toBe(vector.pairSecret);
    }
  });

  it.each(vector.refusedHellos)('refuses a hello when: $why', async ({ envelope }) => {
    const { answering } = await replay(vector);
    expect(await Responder.answer(answering, envelopeOf(vector.hello))).toBeDefined();
    expect(await Responder.answer(answering, envelopeOf(envelope))).toBeUndefined();
  });

  it.each(vector.refusedReplies)('refuses a reply when: $why', async ({ envelope }) => {
    const { start } = await replay(vector);
    expect(await start().finish(envelopeOf(envelope))).toBeUndefined();
  });

  it.each(vector.refusedFinishes)('refuses a finish when: $why', async ({ envelope }) => {
    const { answer } = await replay(vector);
    expect(await (await answer()).complete(envelopeOf(envelope))).toBeUndefined();
  });

  it.each(vector.refusedWelcomes)('refuses a welcome when: $why', async ({ envelope }) => {
    const starting = (await replay(vector)).start();
    expect(await starting.finish(envelopeOf(vector.reply))).toBeDefined();
    expect(await starting.complete(envelopeOf(envelope))).toBeUndefined();
  });
});

/** Both ends of the session the records belong to. */
async function openSession() {
  const vector = vectors.handshakes.find(({ purpose }) => purpose === 2);
  if (!vector) throw new Error('There is no session handshake');
  const { start, answer } = await replay(vector);
  const starting = start();
  await starting.finish(envelopeOf(vector.reply));
  const started = await starting.complete(envelopeOf(vector.welcome));
  const answered = await (await answer()).complete(envelopeOf(vector.finish));
  if (!started || !answered) throw new Error('The handshake failed');
  return { initiator: started.session, responder: answered.session };
}

describe.each([
  { from: 'initiator', to: 'responder', vector: vectors.records.fromInitiator },
  { from: 'responder', to: 'initiator', vector: vectors.records.fromResponder },
] as const)('records from the $from', ({ to, vector }) => {
  const open = (session: Session, envelope: string) =>
    session.open(Kind.record, envelopeOf(envelope).body);

  async function expectAccepted(session: Session, records: typeof vector.accepted) {
    for (const { type, messageId, content, envelope } of records) {
      const plaintext = await open(session, envelope);
      expect(plaintext && readRecord(plaintext)).toEqual({
        type,
        id: fromBase64Url(messageId),
        content: fromBase64Url(content),
      });
    }
  }

  it.each(vector.refused)('are refused when: $why', async ({ envelope }) => {
    const session = (await openSession())[to];
    await expectAccepted(session, vector.accepted);
    expect(await open(session, envelope)).toBeUndefined();
    // What was refused must not stop the real ones.
    await expectAccepted(session, vector.acceptedAfterRefused);
  });

  it.each(vector.malformed)('are dropped when: $why', async ({ envelope }) => {
    const plaintext = await open((await openSession())[to], envelope);
    if (!plaintext) throw new Error('The record did not open');
    expect(readRecord(plaintext)).toBeUndefined();
  });
});

it('a reset is only a header', () => {
  const { sessionId } = envelopeOf(vectors.reset);
  const reset = encodeEnvelope({ kind: Kind.reset, sessionId, body: new Uint8Array(0) });
  expect(toBase64Url(reset)).toBe(vectors.reset);
});

it.each(vectors.malformedEnvelopes)('drops an envelope with $why', ({ envelope }) => {
  expect(decodeEnvelope(fromBase64Url(envelope))).toBeUndefined();
});
