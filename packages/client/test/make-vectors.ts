/**
 * Makes the test vectors that every app has to match. It follows docs/protocol.md on its own and
 * shares no code with the client, so a mistake in the client can't hide in the vectors.
 */
import { hkdfSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { makeTypedCodeVectors, typedCodeVectorsFile } from './typed-code-vectors.ts';
import { handshake } from './vector-handshake.ts';
import {
  type Device,
  device,
  envelope,
  fixed,
  flip,
  HEADER_BYTES,
  join,
  KIND,
  refusals,
  seal,
  text,
  utf8,
} from './vector-tools.ts';

const COUNTER_BYTES = 8;

/** Records one side sends, in the session a handshake left behind. */
function records(sessionId: Buffer, key: Buffer, otherKey: Buffer) {
  const record = (counter: number, type: number, id: Buffer, content: string) => {
    const plaintext = join(Uint8Array.of(type), id, utf8(content));
    return {
      counter,
      type,
      messageId: text(id),
      content: text(utf8(content)),
      envelope: text(seal(KIND.record, key, sessionId, counter, plaintext)),
    };
  };
  const last = record(7, 0, fixed('message 4', 16), 'Grüße 👋');
  // Counter 0 went to the finish or the welcome. A gap is allowed: the relay may drop a message.
  const accepted = [
    record(1, 0, fixed('message 1', 16), 'hello'),
    record(2, 0, fixed('message 2', 16), ''),
    record(3, 1, fixed('message 3', 16), ''),
    last,
  ];
  const plaintext = join(Uint8Array.of(0), fixed('message 5', 16), utf8('late'));
  const at = (counter: number, from = key, kind = KIND.record, session = sessionId) =>
    seal(kind, from, session, counter, plaintext);
  /** The encrypted part of another envelope, passed off as a record of this session. */
  const disguised = (other: Buffer) =>
    envelope(KIND.record, sessionId, other.subarray(HEADER_BYTES));
  const refused = refusals([
    ['it is the last record again', Buffer.from(last.envelope, 'base64url')],
    ['its counter is lower than the last one', at(5)],
    ['its content was changed', flip(at(8), HEADER_BYTES + COUNTER_BYTES)],
    ['its tag was changed', flip(at(8), at(8).length - 1)],
    ['its counter was changed', flip(at(8), HEADER_BYTES + COUNTER_BYTES - 1)],
    ['it uses the key for the other direction', at(8, otherKey)],
    ['it was encrypted as another kind', disguised(at(8, key, KIND.finish))],
    [
      'it was encrypted for another session',
      disguised(at(8, key, KIND.record, fixed('other session', 16))),
    ],
    ['it is too short to hold a tag', at(8).subarray(0, HEADER_BYTES + COUNTER_BYTES + 15)],
  ]);
  // The second needs more than 32 bits, and its lower 32 alone would look like an old counter.
  const acceptedAfterRefused = [
    record(8, 0, fixed('message 6', 16), 'still here'),
    record(2 ** 32 + 1, 0, fixed('message 7', 16), 'far ahead'),
  ];
  const malformed = refusals([
    [
      'its type is unknown',
      seal(KIND.record, key, sessionId, 2 ** 32 + 2, join(Uint8Array.of(2), plaintext.subarray(1))),
    ],
    [
      'its message ID is cut short',
      seal(KIND.record, key, sessionId, 2 ** 32 + 3, plaintext.subarray(0, 16)),
    ],
    ['it holds nothing', seal(KIND.record, key, sessionId, 2 ** 32 + 4, Buffer.alloc(0))],
  ]);
  return { accepted, refused, acceptedAfterRefused, malformed };
}

/** Another spelling of the same 32 bytes: base64url has two bits left over at the end. */
function withSpareBits(bytes: Buffer) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const right = text(bytes);
  return right.slice(0, -1) + alphabet.charAt(alphabet.indexOf(right.slice(-1)) + 1);
}

function pairingCode(host: Device, secret: Buffer) {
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
        link: link({ secret: `${text(secret)}!` }),
      },
      { why: 'the secret is padded', link: link({ secret: `${text(secret)}=` }) },
      { why: 'the secret has spare bits set', link: link({ secret: withSpareBits(secret) }) },
      { why: 'the device ID has spare bits set', link: link({ host: withSpareBits(host.id) }) },
      { why: 'there is no secret', link: link().replace(/&secret=.*/, '') },
    ],
  };
}

function relaySignIn(from: Device, relayUrl: string, host: string) {
  const nonce = fixed(`relay challenge from ${host}`, 32);
  const signed = join(utf8(`tippi-relay auth v1\0${host}\0`), from.id, nonce);
  return {
    relayUrl,
    host,
    nonce: text(nonce),
    signed: text(signed),
    signature: text(from.sign(signed)),
  };
}

export function makeVectors() {
  const initiator = device('initiator');
  const responder = device('responder');
  const describe = ({ seed, publicKey, id }: Device) => ({
    seed: text(seed),
    publicKey: text(publicKey),
    deviceId: text(id),
  });
  const codeSecret = fixed('pairing code', 32);
  // The initiator scans the code that the responder shows. Their later session uses what it left.
  const pairing = handshake(1, codeSecret, initiator, responder);
  const session = handshake(2, pairing.keys.pairSecret, initiator, responder);
  const { sessionId, toResponder, toInitiator } = session.keys;
  return {
    version: 1,
    initiator: describe(initiator),
    responder: describe(responder),
    relaySignIns: [
      relaySignIn(initiator, 'wss://relay.example.com', 'relay.example.com'),
      relaySignIn(initiator, 'wss://relay.example.com:443', 'relay.example.com'),
      relaySignIn(initiator, 'wss://Relay.Example.com:8443', 'relay.example.com:8443'),
    ],
    pairingCode: pairingCode(responder, codeSecret),
    handshakes: [pairing.vector, session.vector],
    records: {
      fromInitiator: records(sessionId, toResponder, toInitiator),
      fromResponder: records(sessionId, toInitiator, toResponder),
    },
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

if (import.meta.main) {
  const write = (file: URL, vectors: object) =>
    writeFileSync(file, `${JSON.stringify(vectors, null, 2)}\n`);
  write(vectorsFile, makeVectors());
  write(typedCodeVectorsFile, makeTypedCodeVectors());
}
