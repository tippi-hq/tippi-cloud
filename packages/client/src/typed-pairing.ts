import { INVITE_TTL_MS, toBase64Url } from '@tippi/relay-protocol';
import { answerCode, startCode } from './cpace.js';
import { decodeEnvelope, encodeEnvelope, Kind, newSessionId } from './envelope.js';
import { LinkError } from './errors.js';
import type { TypedCode } from './typed-code.js';

const ANSWER_TIMEOUT_MS = 15_000;

interface OpenCode {
  readonly code: TypedCode;
  readonly expiresAt: number;
}

export interface TypedPairingOptions {
  readonly deviceId: string;
  transmit(peer: string, bytes: Uint8Array): Promise<void>;
  /** Runs when a peer has used this device's code, before the peer is answered. */
  onSecret(peer: string, secret: Uint8Array<ArrayBuffer>): void;
}

/** Turns typed codes into the secret that the pairing handshake needs. */
export class TypedPairing {
  /** Codes this device is showing, by invite ID. */
  readonly #open = new Map<string, OpenCode>();
  /** Devices that found one of those codes, and have one try at its secret half. */
  readonly #trying = new Map<string, OpenCode>();
  /** Devices whose try is being answered, and the code it is for. */
  readonly #answering = new Map<string, OpenCode>();
  /** Exchanges this device started, by peer. */
  readonly #started = new Map<
    string,
    PromiseWithResolvers<Uint8Array> & { readonly sessionId: string }
  >();

  constructor(private readonly options: TypedPairingOptions) {}

  show(invite: string, code: TypedCode): void {
    this.#open.set(invite, { code, expiresAt: Date.now() + INVITE_TTL_MS });
  }

  /** Ends the codes no peer has used yet. */
  withdraw(): void {
    this.#open.clear();
  }

  /** Peers that have used a code and haven't been answered yet. */
  pairing(): string[] {
    for (const [peer, { expiresAt }] of this.#trying) {
      if (expiresAt <= Date.now()) this.#trying.delete(peer);
    }
    return [...this.#trying.keys(), ...this.#answering.keys()];
  }

  /** The relay says this peer has used a code. Returns whether this device was showing it. */
  joined(peer: string, invite: string): boolean {
    const opened = this.#open.get(invite);
    this.#open.delete(invite);
    if (opened) this.#trying.set(peer, opened);
    return !!opened;
  }

  /** Agrees a secret with the device showing the code this person typed. */
  async agree(peer: string, code: TypedCode): Promise<Uint8Array<ArrayBuffer>> {
    const sessionId = newSessionId();
    const context = { code, typing: this.options.deviceId, showing: peer, sessionId };
    const { start, finish } = await startCode(context);
    const answered = Promise.withResolvers<Uint8Array>();
    this.#started.set(peer, { ...answered, sessionId: toBase64Url(sessionId) });
    const timer = setTimeout(() => answered.reject(new LinkError('timeout')), ANSWER_TIMEOUT_MS);
    try {
      const envelope = encodeEnvelope({ kind: Kind.codeStart, sessionId, body: start });
      const [answer] = await Promise.all([answered.promise, this.options.transmit(peer, envelope)]);
      const secret = await finish(answer);
      if (!secret) throw new LinkError('pairing_code_wrong');
      return secret;
    } finally {
      clearTimeout(timer);
      this.#started.delete(peer);
    }
  }

  /** Handles a message if it is about a typed code. Returns false if it isn't. */
  receive(peer: string, bytes: Uint8Array<ArrayBuffer>): boolean {
    if (bytes[1] !== Kind.codeStart && bytes[1] !== Kind.codeAnswer) return false;
    const envelope = decodeEnvelope(bytes);
    if (envelope?.kind === Kind.codeStart) {
      this.#answer(peer, envelope.sessionId, envelope.body).catch(() => {
        // The peer or the relay is gone. The code is used up, so the peer needs a new one anyway.
      });
    } else if (envelope?.kind === Kind.codeAnswer) {
      const started = this.#started.get(peer);
      if (started?.sessionId === toBase64Url(envelope.sessionId)) started.resolve(envelope.body);
    }
    return true;
  }

  /** Ends this peer's try at a code, for when it uses a scanned one instead. */
  endTry(peer: string): void {
    this.#trying.delete(peer);
    this.#answering.delete(peer);
  }

  forget(peer: string): void {
    this.endTry(peer);
    this.#started.get(peer)?.reject(new LinkError('not_paired'));
  }

  close(): void {
    for (const { reject } of this.#started.values()) reject(new LinkError('closed'));
  }

  async #answer(
    peer: string,
    sessionId: Uint8Array<ArrayBuffer>,
    start: Uint8Array,
  ): Promise<void> {
    const opened = this.#trying.get(peer);
    // Given up before anything is awaited, so two starts at once can't both get an answer.
    this.#trying.delete(peer);
    if (!opened || opened.expiresAt <= Date.now()) return;
    const context = {
      code: opened.code,
      typing: peer,
      showing: this.options.deviceId,
      sessionId,
    };
    this.#answering.set(peer, opened);
    const answered = await answerCode(context, start);
    // Ended in the meantime, so it gets no answer.
    if (this.#answering.get(peer) !== opened) return;
    this.#answering.delete(peer);
    if (!answered) return;
    this.options.onSecret(peer, answered.secret);
    const envelope = { kind: Kind.codeAnswer, sessionId, body: answered.answer };
    await this.options.transmit(peer, encodeEnvelope(envelope));
  }
}
