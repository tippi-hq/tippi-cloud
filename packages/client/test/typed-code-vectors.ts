/**
 * Test vectors for what version 2 added: codes people type. Its CPace runs on libsodium and the
 * client's on @noble/curves, so a mistake in either one shows.
 */
import { createHash, hkdfSync } from 'node:crypto';
import sodium from 'libsodium-wrappers-sumo';
import { type Device, device, fixed, flip, join, refusals, text, utf8 } from './vector-tools.ts';

await sodium.ready;

const sha512 = (...parts: Uint8Array[]) =>
  createHash('sha512')
    .update(join(...parts))
    .digest();
const withLengths = (...parts: Uint8Array[]) =>
  join(...parts.flatMap((part) => [Uint8Array.of(part.length), part]));
const hkdf = (input: Uint8Array, label: string) =>
  Buffer.from(hkdfSync('sha256', input, '', utf8(`tippi v2 ${label}\0`), 32));
const nothing = Buffer.alloc(0);

/** A whole CPace run, as both sides see it. */
export function cpace(inputs: {
  password: Buffer;
  channel: Buffer;
  sessionId: Buffer;
  scalars: [Buffer, Buffer];
  associated?: [Buffer, Buffer];
}) {
  const { password, channel, sessionId, scalars, associated = [nothing, nothing] } = inputs;
  const dsi = utf8('CPaceRistretto255');
  const padding = Buffer.alloc(128 - (1 + password.length) - (1 + dsi.length) - 1);
  const hash = sha512(withLengths(dsi, password, padding, channel, sessionId));
  const generator = sodium.crypto_core_ristretto255_from_hash(hash);
  const share = (scalar: Buffer) =>
    Buffer.from(sodium.crypto_scalarmult_ristretto255(scalar, generator));
  const first = share(scalars[0]);
  const second = share(scalars[1]);
  const point = Buffer.from(sodium.crypto_scalarmult_ristretto255(scalars[0], second));
  const key = sha512(
    withLengths(utf8('CPaceRistretto255_ISK'), sessionId, point),
    withLengths(first, associated[0], second, associated[1]),
  );
  return { generator: Buffer.from(generator), first, second, point, key };
}

const envelope = (kind: 7 | 8, sessionId: Buffer, body: Buffer) =>
  join(Uint8Array.of(2, kind), sessionId, body);

/** The typing device is the pairing's initiator, and the showing one its responder. */
function exchange(typing: Device, showing: Device, name: string, secret: string) {
  const sessionId = fixed('typed code session', 16);
  const scalar = (from: string) => {
    const bytes = fixed(`typed code scalar of the ${from} device`, 32);
    bytes.writeUInt8(bytes.readUInt8(31) & 0x0f, 31);
    return bytes;
  };
  const scalars: [Buffer, Buffer] = [scalar('typing'), scalar('showing')];
  const run = (typed: string) => {
    const channel = withLengths(utf8('tippi v2 code'), typing.id, showing.id, utf8(name));
    return cpace({ password: utf8(typed), channel, sessionId, scalars });
  };
  const { generator, first, second, point, key } = run(secret);
  const wrong = run('0000');
  const check = hkdf(key, 'code check');
  const start = (share: Buffer) => envelope(7, sessionId, share);
  const answer = (share: Buffer, proof: Buffer) => envelope(8, sessionId, join(share, proof));
  // The first isn't the encoding of any point. The second is the neutral element.
  const notAPoint = Buffer.from(
    '2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c',
    'hex',
  );
  const neutral = Buffer.alloc(32);
  return {
    sessionId: text(sessionId),
    typingScalar: text(scalars[0]),
    showingScalar: text(scalars[1]),
    generator: text(generator),
    sharedPoint: text(point),
    key: text(key),
    check: text(check),
    sharedSecret: text(hkdf(key, 'code secret')),
    start: text(start(first)),
    answer: text(answer(second, check)),
    refusedStarts: refusals([
      ['its share is not a point', start(notAPoint)],
      ['its share is the neutral element', start(neutral)],
      ['it is cut short', start(first.subarray(1))],
      ['it is too long', start(join(first, Buffer.alloc(1)))],
    ]),
    refusedAnswers: refusals([
      ['the other device has another code', answer(wrong.second, hkdf(wrong.key, 'code check'))],
      ['the check was changed', answer(second, flip(check, 31))],
      ['the share was changed', answer(first, check)],
      ['its share is not a point', answer(notAPoint, check)],
      ['its share is the neutral element', answer(neutral, check)],
      ['it is cut short', answer(second, check.subarray(1))],
      ['it is too long', answer(second, join(check, Buffer.alloc(1)))],
    ]),
  };
}

export function makeTypedCodeVectors() {
  const typing = device('initiator');
  const showing = device('responder');
  const [name, secret] = ['K7QM4X', '10TP'];
  return {
    version: 2,
    typingDeviceId: text(typing.id),
    showingDeviceId: text(showing.id),
    code: `${name}-${secret}`,
    name,
    secret,
    inviteId: text(hkdf(utf8(name), 'code name')),
    sameCode: [
      'K7QM4X10TP',
      'k7qm4x-10tp',
      ' K7QM4 XIOTP ',
      'k7qm-4xlo-tp',
      'K7QM4X\u201310TP',
      'K7QM4X\u00a010TP',
    ],
    notCodes: [
      '',
      'K7QM-4X10',
      'K7QM4X-10T',
      'K7QM4X-10TP0',
      'K7QM4X-10TU',
      'K7QM4X_10TP',
      'K7QM4X-10Té',
      'K7QM4X-1ß0',
      'K7QM4X-\u01310TP',
    ],
    exchange: exchange(typing, showing, name, secret),
  };
}

export const typedCodeVectorsFile = new URL('../test-vectors/v2.json', import.meta.url);
