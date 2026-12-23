/**
 * Makes the test vectors that every app has to reproduce. It follows docs/protocol.md on its own and
 * shares no code with the client, so a mistake in the client can't hide in the vectors.
 */
import { createCipheriv, createHash, createPrivateKey, hkdfSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';

const utf8 = (text: string) => Buffer.from(text, 'utf8');
const join = (...parts: Uint8Array[]) => Buffer.concat(parts);
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = (...parts: Uint8Array[]) =>
  createHash('sha256')
    .update(join(...parts))
    .digest();
/** Bytes that look random but are the same every time. */
const fixed = (name: string, length: number) =>
  Buffer.from(hkdfSync('sha256', utf8(name), '', 'tippi test vectors', length));
const flip = (bytes: Uint8Array, index: number) => {
  const changed = Buffer.from(bytes);
  changed.writeUInt8(changed.readUInt8(index) ^ 1, index);
  return changed;
};

const KIND = { hello: 1, reply: 2, finish: 3, welcome: 4, record: 5, reset: 6 };
const CIPHERTEXT_BYTES = 1120;
const HEADER_BYTES = 18;

function device(name: string) {
  const seed = fixed(name, 32);
  const pkcs8 = join(Buffer.from('302e020100300506032b657004220420', 'hex'), seed);
  const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const publicKey = Buffer.from(privateKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  const id = sha256(publicKey);
  return { seed, publicKey, id, sign: (bytes: Uint8Array) => sign(null, bytes, privateKey) };
}
type Device = ReturnType<typeof device>;

const envelope = (kind: number, sessionId: Uint8Array, body: Uint8Array) =>
  join(Uint8Array.of(1, kind), sessionId, body);

function seal(
  kind: number,
  key: Uint8Array,
  sessionId: Uint8Array,
  counter: number,
  plain: Buffer,
) {
  const position = Buffer.alloc(8);
  position.writeBigUInt64BE(BigInt(counter));
  const cipher = createCipheriv('aes-256-gcm', key, join(Buffer.alloc(4), position));
  cipher.setAAD(envelope(kind, sessionId, Buffer.alloc(0)));
  const sealed = join(cipher.update(plain), cipher.final(), cipher.getAuthTag());
  return envelope(kind, sessionId, join(position, sealed));
}

const prove = (role: 'initiator' | 'responder', from: Device, transcript: Uint8Array) =>
  join(from.publicKey, from.sign(join(utf8(`tippi v1 ${role}\0`), transcript)));

function handshake(name: string, purpose: 1 | 2, initiator: Device, responder: Device) {
  const sharedSecret = fixed(`${name} shared secret`, 32);
  const sessionId = fixed(`${name} session`, 16);
  const kemSeed = fixed(`${name} kem key`, 32);
  const encapsulationSeed = fixed(`${name} encapsulation`, 64);
  const { publicKey } = xwing.keygen(kemSeed);
  const { cipherText, sharedSecret: kemSecret } = xwing.encapsulate(publicKey, encapsulationSeed);
  const helloBody = join(Uint8Array.of(purpose), publicKey);
  const transcript = sha256(
    utf8('tippi v1 handshake\0'),
    Uint8Array.of(purpose),
    initiator.id,
    responder.id,
    sessionId,
    helloBody,
    cipherText,
  );
  const derive = (label: string, shared: Uint8Array = sharedSecret) =>
    Buffer.from(
      hkdfSync('sha256', join(kemSecret, shared), transcript, utf8(`tippi v1 ${label}\0`), 32),
    );
  const toResponder = derive('initiator to responder');
  const toInitiator = derive('responder to initiator');
  const nothing = Buffer.alloc(0);

  const reply = (proof: Buffer) => envelope(KIND.reply, sessionId, join(cipherText, proof));
  const finish = (proof: Buffer, key = toResponder) => seal(KIND.finish, key, sessionId, 0, proof);
  const goodReply = reply(prove('responder', responder, transcript));
  const goodFinish = finish(prove('initiator', initiator, transcript));
  const goodWelcome = seal(KIND.welcome, toInitiator, sessionId, 0, nothing);

  const stranger = device('stranger');
  const wrongSecret = fixed('wrong shared secret', 32);
  const refused = {
    replies: [
      ['the ciphertext was changed', flip(goodReply, HEADER_BYTES)],
      ['the signature was changed', flip(goodReply, goodReply.length - 1)],
      ['another device signed it', reply(prove('responder', stranger, transcript))],
      ['it is signed as the initiator', reply(prove('initiator', responder, transcript))],
      [
        'it is signed for another handshake',
        reply(prove('responder', responder, sha256(transcript))),
      ],
      ['it is cut short', goodReply.subarray(0, HEADER_BYTES + CIPHERTEXT_BYTES)],
      ['it is too long', join(goodReply, Buffer.alloc(1))],
    ],
    finishes: [
      ['it was changed', flip(goodFinish, goodFinish.length - 1)],
      ['another device signed it', finish(prove('initiator', stranger, transcript))],
      ['it is signed as the responder', finish(prove('responder', initiator, transcript))],
      [
        'the sender has another shared secret',
        finish(
          prove('initiator', initiator, transcript),
          derive('initiator to responder', wrongSecret),
        ),
      ],
      [
        'it uses the key for the other direction',
        finish(prove('initiator', initiator, transcript), toInitiator),
      ],
      ['it is empty', finish(nothing)],
    ],
    welcomes: [
      ['it was changed', flip(goodWelcome, goodWelcome.length - 1)],
      [
        'the sender has another shared secret',
        seal(KIND.welcome, derive('responder to initiator', wrongSecret), sessionId, 0, nothing),
      ],
      [
        'it uses the key for the other direction',
        seal(KIND.welcome, toResponder, sessionId, 0, nothing),
      ],
      ['it holds something', seal(KIND.welcome, toInitiator, sessionId, 0, Buffer.alloc(1))],
      [
        'it was encrypted as a record',
        envelope(
          KIND.welcome,
          sessionId,
          seal(KIND.record, toInitiator, sessionId, 0, nothing).subarray(HEADER_BYTES),
        ),
      ],
    ],
  } satisfies Record<string, [string, Buffer][]>;

  return {
    keys: { sessionId, toResponder, toInitiator },
    vector: {
      purpose,
      sharedSecret: text(sharedSecret),
      sessionId: text(sessionId),
      kemSeed: text(kemSeed),
      kemPublicKey: text(publicKey),
      encapsulationSeed: text(encapsulationSeed),
      ciphertext: text(cipherText),
      kemSecret: text(kemSecret),
      transcript: text(transcript),
      initiatorToResponderKey: text(toResponder),
      responderToInitiatorKey: text(toInitiator),
      pairSecret: text(derive('pair secret')),
      hello: text(envelope(KIND.hello, sessionId, helloBody)),
      reply: text(goodReply),
      finish: text(goodFinish),
      welcome: text(goodWelcome),
      refusedReplies: refusals(refused.replies),
      refusedFinishes: refusals(refused.finishes),
      refusedWelcomes: refusals(refused.welcomes),
    },
  };
}

const refusals = (all: [string, Uint8Array][]) =>
  all.map(([why, bytes]) => ({ why, envelope: text(bytes) }));

/** Records from the initiator, in the session a handshake left behind. */
function records({ sessionId, toResponder, toInitiator }: ReturnType<typeof handshake>['keys']) {
  const record = (counter: number, type: number, id: Buffer, content: string) => {
    const plaintext = join(Uint8Array.of(type), id, utf8(content));
    const sealed = seal(KIND.record, toResponder, sessionId, counter, plaintext);
    return {
      counter,
      type,
      messageId: text(id),
      content: text(utf8(content)),
      envelope: text(sealed),
    };
  };
  // Counter 0 went to the finish message. A gap is allowed: the relay may drop a message.
  const accepted = [
    record(1, 0, fixed('message 1', 16), 'hello'),
    record(2, 0, fixed('message 2', 16), ''),
    record(3, 1, fixed('message 3', 16), ''),
    record(7, 0, fixed('message 4', 16), 'Grüße 👋'),
  ];
  const plaintext = join(Uint8Array.of(0), fixed('message 5', 16), utf8('late'));
  const at = (counter: number, key = toResponder, kind = KIND.record) =>
    seal(kind, key, sessionId, counter, plaintext);
  const refused = refusals([
    ['it is the last record again', at(7)],
    ['its counter is lower than the last one', at(5)],
    ['its content was changed', flip(at(8), at(8).length - 1)],
    ['its counter was changed', flip(at(8), HEADER_BYTES + 7)],
    ['it uses the key for the other direction', at(8, toInitiator)],
    [
      'it was encrypted as another kind',
      envelope(KIND.record, sessionId, at(8, toResponder, KIND.finish).subarray(HEADER_BYTES)),
    ],
    [
      'it was encrypted for another session',
      envelope(
        KIND.record,
        sessionId,
        seal(KIND.record, toResponder, fixed('other session', 16), 8, plaintext).subarray(
          HEADER_BYTES,
        ),
      ),
    ],
    ['it is too short to hold a tag', at(8).subarray(0, HEADER_BYTES + 8 + 15)],
  ]);
  return { accepted, refused };
}

function pairingCode(host: Device) {
  const secret = fixed('pairing code', 32);
  const relayUrl = 'wss://relay.example.com';
  const link = (changes: Record<string, string> = {}) => {
    const values = {
      v: '1',
      relay: relayUrl,
      host: text(host.id),
      secret: text(secret),
      ...changes,
    };
    return `tippi://pair?${new URLSearchParams(values)}`;
  };
  return {
    link: link(),
    relayUrl,
    host: text(host.id),
    secret: text(secret),
    inviteId: text(Buffer.from(hkdfSync('sha256', secret, '', utf8('tippi v1 invite id\0'), 32))),
    refused: [
      { why: 'another version', link: link({ v: '2' }) },
      { why: 'another scheme', link: link().replace('tippi:', 'https:') },
      { why: 'another action', link: link().replace('pair', 'open') },
      { why: 'the relay is not an address', link: link({ relay: 'relay' }) },
      { why: 'the device ID is too short', link: link({ host: text(host.id.subarray(1)) }) },
      { why: 'the secret is too short', link: link({ secret: text(secret.subarray(1)) }) },
      {
        why: 'the secret is not base64url',
        link: link({ secret: `${text(secret).slice(0, -1)}!` }),
      },
      { why: 'there is no secret', link: link().replace(/&secret=.*/, '') },
    ],
  };
}

function relaySignIn(from: Device) {
  const host = 'relay.example.com';
  const nonce = fixed('relay challenge', 32);
  const signed = join(utf8(`tippi-relay auth v1\0${host}\0`), from.id, nonce);
  return { host, nonce: text(nonce), signed: text(signed), signature: text(from.sign(signed)) };
}

export function makeVectors() {
  const initiator = device('initiator');
  const responder = device('responder');
  const describe = ({ seed, publicKey, id }: Device) => ({
    seed: text(seed),
    publicKey: text(publicKey),
    deviceId: text(id),
  });
  const pairing = handshake('pairing', 1, initiator, responder);
  const session = handshake('session', 2, initiator, responder);
  const { sessionId } = session.keys;
  return {
    version: 1,
    initiator: describe(initiator),
    responder: describe(responder),
    relaySignIn: relaySignIn(initiator),
    pairingCode: pairingCode(responder),
    handshakes: [pairing.vector, session.vector],
    records: records(session.keys),
    reset: text(envelope(KIND.reset, sessionId, Buffer.alloc(0))),
    malformedEnvelopes: refusals([
      ['another version', join(Uint8Array.of(2, KIND.reset), sessionId)],
      ['an unknown kind', envelope(7, sessionId, Buffer.alloc(0))],
      ['kind zero', envelope(0, sessionId, Buffer.alloc(0))],
      ['the header is cut short', envelope(KIND.reset, sessionId.subarray(1), Buffer.alloc(0))],
      ['nothing at all', Buffer.alloc(0)],
    ]),
  };
}

export const vectorsFile = new URL('../test-vectors/v1.json', import.meta.url);

if (import.meta.main) writeFileSync(vectorsFile, `${JSON.stringify(makeVectors(), null, 2)}\n`);
