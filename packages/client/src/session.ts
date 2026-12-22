import { concatBytes, MAX_PAYLOAD_BYTES, toBase64Url } from '@tippi/relay-protocol';
import { encodeHeader, HEADER_BYTES, type Kind } from './envelope.js';

const COUNTER_BYTES = 8;
const TAG_BYTES = 16;

/** The most plaintext one record can hold. */
export const MAX_RECORD_BYTES = MAX_PAYLOAD_BYTES - HEADER_BYTES - COUNTER_BYTES - TAG_BYTES;

/** How long a session's keys are used before the devices agree new ones. */
export const SESSION_MAX_AGE_MS = 60 * 60 * 1000;
/** How many records one key encrypts. AES-GCM's own limit is far higher. */
const SESSION_MAX_RECORDS = 2 ** 20;

export interface SessionKeys {
  readonly sending: CryptoKey;
  readonly receiving: CryptoKey;
}

/** An encrypted conversation between two devices, with one key for each direction. */
export class Session {
  readonly key: string;
  #sent = 0;
  #lastReceived = -1;

  constructor(
    readonly id: Uint8Array<ArrayBuffer>,
    private readonly keys: SessionKeys,
    private readonly startedAt: number,
  ) {
    this.key = toBase64Url(id);
  }

  /** Whether the devices should agree new keys before sending more. */
  isWornOut(now: number): boolean {
    return now - this.startedAt >= SESSION_MAX_AGE_MS || this.#sent >= SESSION_MAX_RECORDS;
  }

  /** Encrypts one message into the body of an envelope of the given kind. */
  async seal(kind: Kind, plaintext: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    // Taken before anything is awaited, so two calls at once can never share a counter.
    const counter = encodeCounter(this.#sent++);
    const sealed = await crypto.subtle.encrypt(
      this.#parameters(kind, counter),
      this.keys.sending,
      plaintext,
    );
    return concatBytes(counter, new Uint8Array(sealed));
  }

  /**
   * Decrypts the body of an envelope. Returns undefined if it was changed, replayed, reordered or
   * made for something else.
   */
  async open(
    kind: Kind,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (body.length < COUNTER_BYTES + TAG_BYTES) return undefined;
    const counter = body.slice(0, COUNTER_BYTES);
    const position = Number(new DataView(counter.buffer).getBigUint64(0));
    if (position <= this.#lastReceived) return undefined;
    try {
      const opened = await crypto.subtle.decrypt(
        this.#parameters(kind, counter),
        this.keys.receiving,
        body.slice(COUNTER_BYTES),
      );
      // Moved only after the check passes, so a forged counter can't block the real messages.
      this.#lastReceived = position;
      return new Uint8Array(opened);
    } catch {
      // Web Crypto throws when the authentication tag is wrong: the message isn't from the peer.
      return undefined;
    }
  }

  #parameters(kind: Kind, counter: Uint8Array<ArrayBuffer>): AesGcmParams {
    return {
      name: 'AES-GCM',
      iv: concatBytes(new Uint8Array(4), counter),
      additionalData: encodeHeader(kind, this.id),
    };
  }
}

function encodeCounter(value: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(COUNTER_BYTES);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}
