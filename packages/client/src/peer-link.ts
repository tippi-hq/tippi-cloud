import { concatBytes, toBase64Url } from '@tippi/relay-protocol';
import { decodeEnvelope, type Envelope, encodeEnvelope, Kind } from './envelope.js';
import { LinkError } from './errors.js';
import { type Established, Initiator, Purpose, purposeOf, Responder } from './handshake.js';
import type { Identity } from './identity.js';
import { MAX_RECORD_BYTES, type Session } from './session.js';

const HANDSHAKE_TIMEOUT_MS = 15_000;
const RECEIPT_TIMEOUT_MS = 30_000;
/** How long the last session stays open after new keys, for messages already on their way. */
const PREVIOUS_SESSION_MS = 60_000;

const RecordType = { message: 0, receipt: 1 } as const;
const MESSAGE_ID_BYTES = 16;
const RECORD_HEADER_BYTES = 1 + MESSAGE_ID_BYTES;

/** The largest message one device can send another through the relay. */
export const MAX_MESSAGE_BYTES = MAX_RECORD_BYTES - RECORD_HEADER_BYTES;

export interface PeerLinkOptions {
  readonly identity: Identity;
  readonly peer: string;
  /** Hands bytes to the relay at once, so they go out in order. Resolves when it passed them on. */
  transmit(bytes: Uint8Array): Promise<void>;
  /** The secret shared with this peer for this purpose, or undefined if there is none. */
  sharedSecret(purpose: Purpose): Promise<Uint8Array<ArrayBuffer> | undefined>;
  /** Runs before a new pairing is used, with the secret it began with. If it fails, the pairing does too. */
  onPairing(
    pairSecret: Uint8Array<ArrayBuffer>,
    sharedSecret: Uint8Array<ArrayBuffer>,
  ): Promise<void>;
  /** The peer is told the message arrived only once this has finished. */
  onMessage(message: Uint8Array<ArrayBuffer>): Promise<void>;
}

interface Receipt extends PromiseWithResolvers<void> {
  readonly session: Session;
}

/** A handshake this device wants, and everyone waiting for it. */
interface Connecting extends PromiseWithResolvers<void> {
  readonly purpose: Purpose;
  initiator?: Initiator;
  /** The peer is starting one too, and theirs is the one that counts. */
  yielded: boolean;
  shared: Promise<void>;
}

/** The encrypted link to one other device: agrees keys, renews them, and carries messages. */
export class PeerLink {
  #current: Session | undefined;
  #previous: Session | undefined;
  #previousTimer: ReturnType<typeof setTimeout> | undefined;
  #responder: Responder | undefined;
  #connecting: Connecting | undefined;
  #disposed = false;
  readonly #receipts = new Map<string, Receipt>();
  #incoming: Promise<void> = Promise.resolve();
  #outgoing: Promise<void> = Promise.resolve();

  constructor(private readonly options: PeerLinkOptions) {}

  /** Sends one message. Resolves once the other device has decrypted and handled it. */
  async send(message: Uint8Array): Promise<void> {
    if (message.length > MAX_MESSAGE_BYTES) throw new LinkError('too_large');
    if (!this.#current || this.#current.isWornOut(Date.now())) await this.connect(Purpose.session);
    const session = this.#current;
    if (!session) throw new LinkError('session_lost');

    const id = crypto.getRandomValues(new Uint8Array(MESSAGE_ID_BYTES));
    const receipt: Receipt = { ...Promise.withResolvers<void>(), session };
    const key = toBase64Url(id);
    this.#receipts.set(key, receipt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#sendRecord(session, RecordType.message, id, message).then(() => {
      // The receipt can beat the relay's own answer, and then there is nothing left to time.
      if (!this.#receipts.has(key)) return;
      timer = setTimeout(() => receipt.reject(new LinkError('timeout')), RECEIPT_TIMEOUT_MS);
    }, receipt.reject);
    try {
      await receipt.promise;
    } finally {
      clearTimeout(timer);
      this.#receipts.delete(key);
    }
  }

  /** Agrees new keys with the peer. Calls made while that is under way share its result. */
  connect(purpose: Purpose): Promise<void> {
    const running = this.#connecting;
    // Pairing leaves a session behind too, so it also serves anyone who only wants a session.
    if (running && (running.purpose === Purpose.pairing || purpose === Purpose.session)) {
      return running.shared;
    }
    const pending = Promise.withResolvers<void>();
    const connecting: Connecting = { ...pending, purpose, yielded: false, shared: pending.promise };
    const timer = setTimeout(() => pending.reject(new LinkError('timeout')), HANDSHAKE_TIMEOUT_MS);
    // Everyone waits on the same promise, so messages sent meanwhile go out in the order they came.
    connecting.shared = pending.promise.finally(() => {
      clearTimeout(timer);
      if (this.#connecting === connecting) this.#connecting = undefined;
    });
    this.#connecting = connecting;
    running?.resolve(connecting.shared);
    this.#sayHello(connecting).catch(pending.reject);
    return connecting.shared;
  }

  /** Takes bytes the relay says came from this peer. Anything that doesn't check out is dropped. */
  receive(bytes: Uint8Array<ArrayBuffer>): void {
    const envelope = decodeEnvelope(bytes);
    if (!envelope) return;
    // One at a time, because each message can change the keys the next one needs.
    this.#incoming = this.#incoming
      .then(() => this.#handle(envelope))
      .catch(() => {
        // Either the bytes were bad or the relay is gone. The sender finds out by timing out.
      });
  }

  /** Ends the link and gives up on everything still waiting. */
  dispose(error: LinkError): void {
    this.#disposed = true;
    this.#connecting?.reject(error);
    for (const receipt of this.#receipts.values()) receipt.reject(error);
    clearTimeout(this.#previousTimer);
    this.#current = undefined;
    this.#previous = undefined;
    this.#responder = undefined;
  }

  async #sayHello(connecting: Connecting): Promise<void> {
    const context = await this.#context(connecting.purpose);
    if (!context) throw new LinkError('not_paired');
    const initiator = await Initiator.start(context);
    if (this.#connecting !== connecting || connecting.yielded) return;
    connecting.initiator = initiator;
    await this.options.transmit(initiator.hello());
  }

  async #handle(envelope: Envelope): Promise<void> {
    if (this.#disposed) return;
    const initiator = this.#connecting?.initiator;
    const responder = this.#responder;
    switch (envelope.kind) {
      case Kind.hello:
        return this.#onHello(envelope);
      case Kind.reply: {
        const finish = isFor(initiator, envelope) && (await initiator.finish(envelope));
        if (finish) await this.options.transmit(finish);
        return;
      }
      case Kind.finish: {
        const established = isFor(responder, envelope) && (await responder.complete(envelope));
        if (!established) return;
        this.#responder = undefined;
        return this.#adopt(responder, established, established.welcome);
      }
      case Kind.welcome: {
        const established = isFor(initiator, envelope) && (await initiator.complete(envelope));
        if (!established) return;
        return this.#adopt(initiator, established).catch(this.#connecting?.reject);
      }
      case Kind.record:
        return this.#onRecord(envelope);
      case Kind.reset:
        return this.#onReset(toBase64Url(envelope.sessionId));
    }
  }

  async #onHello(hello: Envelope): Promise<void> {
    const purpose = purposeOf(hello);
    const context = purpose && (await this.#context(purpose));
    if (!context || this.#prefersOwn(purpose)) return;
    const responder = await Responder.answer(context, hello);
    // Asked again, because this device may have started its own handshake while answering.
    if (!responder || this.#prefersOwn(purpose)) return;
    if (this.#connecting) {
      this.#connecting.yielded = true;
      this.#connecting.initiator = undefined;
    }
    this.#responder = responder;
    await this.options.transmit(responder.reply);
  }

  /**
   * Settles which handshake counts when both devices start one. Both must reach the same answer:
   * pairing beats a session, and otherwise the lower ID's counts.
   */
  #prefersOwn(theirs: Purpose): boolean {
    const own = this.#connecting;
    if (!own || own.yielded) return false;
    if (own.initiator?.isFinishing) return true;
    if (own.purpose !== theirs) return own.purpose === Purpose.pairing;
    return this.options.identity.deviceId < this.options.peer;
  }

  async #onRecord({ sessionId, body }: Envelope): Promise<void> {
    const session = this.#find(toBase64Url(sessionId));
    if (!session) {
      // This device may have restarted. The peer should agree new keys instead of waiting.
      const reset = { kind: Kind.reset, sessionId, body: new Uint8Array(0) };
      return this.options.transmit(encodeEnvelope(reset));
    }
    const plaintext = await session.open(Kind.record, body);
    const record = plaintext && readRecord(plaintext);
    if (!record || this.#disposed) return;
    const { type, id, content } = record;
    if (type === RecordType.receipt) {
      this.#receipts.get(toBase64Url(id))?.resolve();
    } else {
      // Not awaited: the app may send to this peer while handling it, which needs this queue.
      this.options
        .onMessage(content)
        .then(() => this.#sendRecord(session, RecordType.receipt, id))
        .catch(() => {
          // No receipt goes out, so the sender knows to send it again.
        });
    }
  }

  /** The peer no longer has a session. A forged one can only cost a new handshake. */
  #onReset(key: string): void {
    const session = this.#find(key);
    if (!session) return;
    if (session === this.#current) this.#current = undefined;
    else this.#previous = undefined;
    this.#giveUp(session);
  }

  /** No receipts come any more for what was sent in this session. */
  #giveUp(session: Session): void {
    for (const receipt of this.#receipts.values()) {
      if (receipt.session === session) receipt.reject(new LinkError('session_lost'));
    }
  }

  /** Starts using a session. The answering side also has a last handshake message to send. */
  async #adopt(
    { purpose, sharedSecret }: Initiator | Responder,
    { session, pairSecret }: Established,
    welcome?: Uint8Array,
  ): Promise<void> {
    if (purpose === Purpose.pairing) await this.options.onPairing(pairSecret, sharedSecret);
    if (this.#disposed) return;
    // Sent before anything can use the session, or a record could overtake it.
    const welcomed = welcome && this.options.transmit(welcome);
    // The peer only starts one this early if it lost the last, for example because it restarted. Its
    // clock may be a little ahead.
    const isEarly = !this.#current?.isWornOut(Date.now() + PREVIOUS_SESSION_MS);
    if (this.#current && welcome && isEarly) this.#giveUp(this.#current);
    this.#previous = this.#current;
    this.#current = session;
    clearTimeout(this.#previousTimer);
    this.#previousTimer = setTimeout(() => {
      this.#previous = undefined;
    }, PREVIOUS_SESSION_MS);
    // A plain session isn't what someone waiting to pair asked for.
    const waiting = this.#connecting;
    if (waiting && (purpose === Purpose.pairing || waiting.purpose === Purpose.session)) {
      waiting.resolve();
    }
    await welcomed;
  }

  #sendRecord(
    session: Session,
    type: number,
    id: Uint8Array,
    content: Uint8Array = new Uint8Array(0),
  ): Promise<void> {
    const sent = this.#outgoing.then(async () => {
      const body = await session.seal(Kind.record, concatBytes(Uint8Array.of(type), id, content));
      const envelope = { kind: Kind.record, sessionId: session.id, body };
      // Wrapped, so the next record waits for this one to leave but not for the relay's answer.
      return { passedOn: this.options.transmit(encodeEnvelope(envelope)) };
    });
    this.#outgoing = sent.then(
      () => undefined,
      () => undefined,
    );
    return sent.then(({ passedOn }) => passedOn);
  }

  async #context(purpose: Purpose) {
    const { identity, peer } = this.options;
    const sharedSecret = await this.options.sharedSecret(purpose);
    return sharedSecret && { identity, peer, purpose, sharedSecret };
  }

  #find(key: string): Session | undefined {
    return [this.#current, this.#previous].find((session) => session?.key === key);
  }
}

function isFor<T extends Initiator | Responder>(
  handshake: T | undefined,
  { sessionId }: Envelope,
): handshake is T {
  return !!handshake && toBase64Url(handshake.sessionId) === toBase64Url(sessionId);
}

/** Reads what was inside a record's encryption. Returns undefined if it isn't one we know. */
export function readRecord(plaintext: Uint8Array<ArrayBuffer>) {
  const type = plaintext[0];
  if (plaintext.length < RECORD_HEADER_BYTES) return undefined;
  if (type !== RecordType.message && type !== RecordType.receipt) return undefined;
  const id = plaintext.slice(1, RECORD_HEADER_BYTES);
  return { type, id, content: plaintext.slice(RECORD_HEADER_BYTES) };
}
