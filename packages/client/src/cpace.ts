import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import { concatBytes, fromBase64Url } from '@tippi/relay-protocol';
import type { TypedCode } from './typed-code.js';

/**
 * CPace, from draft-irtf-cfrg-cpace-21, with ristretto255 and SHA-512. It turns a short code that both
 * devices know into a full-strength secret. Nobody can test guesses against what was sent.
 */
const { Point } = ristretto255;
type Point = InstanceType<typeof Point>;

const SHARE_BYTES = 32;
const CHECK_BYTES = 32;
const HASH_BLOCK_BYTES = 128;

const encoder = new TextEncoder();
const DSI = encoder.encode('CPaceRistretto255');
const DSI_ISK = encoder.encode('CPaceRistretto255_ISK');

/** What both devices put in. The keys only match if all of it does. */
export interface CpaceInputs {
  readonly password: Uint8Array;
  readonly channel: Uint8Array;
  readonly sessionId: Uint8Array;
}

/** Joins byte strings with each one's length in front. All of ours are shorter than 128 bytes. */
export function withLengths(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  return concatBytes(...parts.flatMap((part) => [Uint8Array.of(part.length), part]));
}

async function sha512(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
}

function numberFrom(littleEndian: Uint8Array): bigint {
  return littleEndian.reduceRight((number, byte) => (number << 8n) | BigInt(byte), 0n);
}

/** One side's one-time secret number, and the share it sends. */
export class CpaceShare {
  private constructor(
    private readonly inputs: CpaceInputs,
    private readonly scalar: bigint,
    readonly bytes: Uint8Array<ArrayBuffer>,
  ) {}

  static async make(inputs: CpaceInputs, random: Uint8Array): Promise<CpaceShare> {
    const { password, channel, sessionId } = inputs;
    const padding = HASH_BLOCK_BYTES - 1 - withLengths(password, DSI).length;
    const zeros = new Uint8Array(Math.max(0, padding));
    const hash = await sha512(withLengths(DSI, password, zeros, channel, sessionId));
    // The group's order is just above 2^252, so a number of 252 bits is always in range.
    const scalar = numberFrom(random) & ((1n << 252n) - 1n);
    const generator = ristretto255_hasher.deriveToCurve?.(hash);
    if (!generator) throw new Error('This build of @noble/curves lacks ristretto255');
    const share = generator.multiply(scalar).toBytes();
    return new CpaceShare(inputs, scalar, new Uint8Array(share));
  }

  /**
   * Works out the key from both shares. Returns undefined if the other one isn't usable. The key says
   * nothing about whether the passwords matched: that takes a check.
   */
  async combine(
    other: Uint8Array,
    role: 'initiator' | 'responder',
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    let point: Point;
    try {
      point = Point.fromBytes(other);
    } catch {
      // Not every 32 bytes are a point. Such a share isn't from a real device.
      return undefined;
    }
    // This one would give the same key whatever the password is.
    if (point.is0()) return undefined;
    const shared = point.multiply(this.scalar).toBytes();
    const [first, second] = role === 'initiator' ? [this.bytes, other] : [other, this.bytes];
    const nothing = new Uint8Array(0);
    return sha512(
      concatBytes(
        withLengths(DSI_ISK, this.inputs.sessionId, shared),
        withLengths(first, nothing, second, nothing),
      ),
    );
  }
}

/** Which devices are using a typed code, and in which exchange. */
export interface CodeContext {
  readonly code: TypedCode;
  /** The device where the code was typed. */
  readonly typing: string;
  readonly showing: string;
  readonly sessionId: Uint8Array<ArrayBuffer>;
}

const newRandom = () => crypto.getRandomValues(new Uint8Array(32));

/**
 * The typing device's side. `finish` returns the secret, or undefined if the code was wrong. Only the
 * test vectors bring their own random bytes, here and in `answerCode`.
 */
export async function startCode(context: CodeContext, random = newRandom()) {
  const share = await CpaceShare.make(inputsOf(context), random);
  const finish = async (answer: Uint8Array): Promise<Uint8Array<ArrayBuffer> | undefined> => {
    if (answer.length !== SHARE_BYTES + CHECK_BYTES) return undefined;
    const key = await share.combine(answer.slice(0, SHARE_BYTES), 'initiator');
    if (!key) return undefined;
    const { secret, check } = await deriveSecrets(key);
    // An ordinary comparison is fine: the code is used up, so its timing helps no second guess.
    const matches = check.every((byte, index) => byte === answer[SHARE_BYTES + index]);
    return matches ? secret : undefined;
  };
  return { start: share.bytes, finish };
}

/** The showing device's side. Call it once for each code, or someone could keep guessing. */
export async function answerCode(context: CodeContext, start: Uint8Array, random = newRandom()) {
  const share = await CpaceShare.make(inputsOf(context), random);
  const key = await share.combine(start, 'responder');
  if (!key) return undefined;
  const { secret, check } = await deriveSecrets(key);
  return { answer: concatBytes(share.bytes, check), secret };
}

function inputsOf({ code, typing, showing, sessionId }: CodeContext): CpaceInputs {
  const channel = withLengths(
    encoder.encode('tippi v2 code'),
    fromBase64Url(typing),
    fromBase64Url(showing),
    encoder.encode(code.name),
  );
  return { password: encoder.encode(code.secret), channel, sessionId };
}

async function deriveSecrets(key: Uint8Array<ArrayBuffer>) {
  const input = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits']);
  const derive = async (label: string) => {
    const info = encoder.encode(`tippi v2 ${label}\0`);
    const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info };
    return new Uint8Array(await crypto.subtle.deriveBits(params, input, 256));
  };
  return { secret: await derive('code secret'), check: await derive('code check') };
}
