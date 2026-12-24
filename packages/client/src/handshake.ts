import { concatBytes, deviceIdFor, fromBase64Url } from '@tippi/relay-protocol';
import { type Envelope, encodeEnvelope, Kind, newSessionId } from './envelope.js';
import type { Identity } from './identity.js';
import {
  decapsulate,
  encapsulate,
  generateKemKeyPair,
  KEM_CIPHERTEXT_BYTES,
  KEM_PUBLIC_KEY_BYTES,
  type KemKeyPair,
} from './kem.js';
import { Session } from './session.js';

/**
 * What a handshake is for. Pairing proves both sides know the pairing code's secret. A session
 * proves both know the secret that pairing left behind.
 */
export const Purpose = { pairing: 1, session: 2 } as const;
export type Purpose = (typeof Purpose)[keyof typeof Purpose];

/** What both sides end up with. */
export interface Established {
  readonly session: Session;
  /** A new secret only these two devices know. After pairing, both keep it for later sessions. */
  readonly pairSecret: Uint8Array<ArrayBuffer>;
}

/** Who is taking part, and the secret they already share. */
export interface HandshakeContext {
  readonly identity: Identity;
  readonly peer: string;
  readonly purpose: Purpose;
  readonly sharedSecret: Uint8Array<ArrayBuffer>;
}

type Encapsulated = Awaited<ReturnType<typeof encapsulate>>;

const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const PROOF_BYTES = PUBLIC_KEY_BYTES + SIGNATURE_BYTES;

/** Reads what a hello is for, before deciding which secret to answer it with. */
export function purposeOf(hello: Envelope): Purpose | undefined {
  if (hello.body.length !== 1 + KEM_PUBLIC_KEY_BYTES) return undefined;
  const purpose = hello.body[0];
  return purpose === Purpose.pairing || purpose === Purpose.session ? purpose : undefined;
}

/** The side that starts a handshake. */
export class Initiator {
  #established: Established | undefined;

  /** Use `start`. Only the test vectors bring their own one-time values. */
  constructor(
    private readonly context: HandshakeContext,
    private readonly keyPair: KemKeyPair,
    readonly sessionId: Uint8Array<ArrayBuffer>,
  ) {}

  static async start(context: HandshakeContext): Promise<Initiator> {
    return new Initiator(context, await generateKemKeyPair(), newSessionId());
  }

  get purpose(): Purpose {
    return this.context.purpose;
  }

  /** What this handshake was started with, which may have ended since. */
  get sharedSecret(): Uint8Array<ArrayBuffer> {
    return this.context.sharedSecret;
  }

  /** Whether the finish message has gone out, so the peer may already be using this session. */
  get isFinishing(): boolean {
    return this.#established !== undefined;
  }

  hello(): Uint8Array<ArrayBuffer> {
    return encodeEnvelope({ kind: Kind.hello, sessionId: this.sessionId, body: this.#helloBody() });
  }

  /** Checks the reply is from the expected device. Returns the finish message to send back. */
  async finish(reply: Envelope): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (this.#established || reply.body.length !== KEM_CIPHERTEXT_BYTES + PROOF_BYTES) {
      return undefined;
    }
    const { identity, peer } = this.context;
    const ciphertext = reply.body.slice(0, KEM_CIPHERTEXT_BYTES);
    const transcript = await transcriptOf({
      purpose: this.context.purpose,
      initiator: identity.deviceId,
      responder: peer,
      sessionId: this.sessionId,
      hello: this.#helloBody(),
      ciphertext,
    });
    const proof = reply.body.slice(KEM_CIPHERTEXT_BYTES);
    if (!(await checkProof('responder', peer, transcript, proof))) return undefined;

    const secret = await decapsulate(this.keyPair.privateKey, ciphertext);
    this.#established = await deriveSession('initiator', this.context, {
      sessionId: this.sessionId,
      transcript,
      secret,
    });
    const body = await this.#established.session.seal(
      Kind.finish,
      await makeProof('initiator', identity, transcript),
    );
    return encodeEnvelope({ kind: Kind.finish, sessionId: this.sessionId, body });
  }

  /** Checks the peer worked out the same keys. The session may be used only after this. */
  async complete(welcome: Envelope): Promise<Established | undefined> {
    const opened = await this.#established?.session.open(Kind.welcome, welcome.body);
    return opened?.length === 0 ? this.#established : undefined;
  }

  #helloBody(): Uint8Array<ArrayBuffer> {
    return concatBytes(Uint8Array.of(this.context.purpose), this.keyPair.publicKey);
  }
}

/** The side that answers a handshake. */
export class Responder {
  private constructor(
    private readonly context: HandshakeContext,
    private readonly transcript: Uint8Array<ArrayBuffer>,
    private readonly established: Established,
    readonly reply: Uint8Array<ArrayBuffer>,
  ) {}

  static async answer(context: HandshakeContext, hello: Envelope): Promise<Responder | undefined> {
    if (purposeOf(hello) !== context.purpose) return undefined;
    let encapsulated: Encapsulated;
    try {
      encapsulated = await encapsulate(hello.body.slice(1));
    } catch {
      // The bytes aren't a valid public key, so there is nothing to answer.
      return undefined;
    }
    return Responder.answerWith(context, hello, encapsulated);
  }

  /** Use `answer`. Only the test vectors bring their own one-time secret. */
  static async answerWith(
    context: HandshakeContext,
    hello: Envelope,
    { ciphertext, secret }: Encapsulated,
  ): Promise<Responder> {
    const { identity, peer, purpose } = context;
    const { sessionId } = hello;
    const transcript = await transcriptOf({
      purpose,
      initiator: peer,
      responder: identity.deviceId,
      sessionId,
      hello: hello.body,
      ciphertext,
    });
    const established = await deriveSession('responder', context, {
      sessionId,
      transcript,
      secret,
    });
    const body = concatBytes(ciphertext, await makeProof('responder', identity, transcript));
    const reply = encodeEnvelope({ kind: Kind.reply, sessionId, body });
    return new Responder(context, transcript, established, reply);
  }

  get purpose(): Purpose {
    return this.context.purpose;
  }

  /** What this handshake was started with, which may have ended since. */
  get sharedSecret(): Uint8Array<ArrayBuffer> {
    return this.context.sharedSecret;
  }

  get sessionId(): Uint8Array<ArrayBuffer> {
    return this.established.session.id;
  }

  /** Checks the peer's identity and keys. Returns the session and the welcome to send back. */
  async complete(finish: Envelope) {
    const proof = await this.established.session.open(Kind.finish, finish.body);
    if (!proof || !(await checkProof('initiator', this.context.peer, this.transcript, proof))) {
      return undefined;
    }
    const body = await this.established.session.seal(Kind.welcome, new Uint8Array(0));
    const welcome = encodeEnvelope({ kind: Kind.welcome, sessionId: this.sessionId, body });
    return { ...this.established, welcome };
  }
}

type Role = 'initiator' | 'responder';

const encoder = new TextEncoder();
const label = (name: string) => encoder.encode(`tippi v1 ${name}\0`);

/** Hashes everything both sides said, so changing any of it makes the handshake fail. */
async function transcriptOf(parts: {
  purpose: Purpose;
  initiator: string;
  responder: string;
  sessionId: Uint8Array;
  hello: Uint8Array;
  ciphertext: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  // Every part has a fixed length, so no two transcripts can read the same.
  const bytes = concatBytes(
    label('handshake'),
    Uint8Array.of(parts.purpose),
    fromBase64Url(parts.initiator),
    fromBase64Url(parts.responder),
    parts.sessionId,
    parts.hello,
    parts.ciphertext,
  );
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

async function makeProof(role: Role, identity: Identity, transcript: Uint8Array) {
  const signed = concatBytes(label(role), transcript);
  const signature = await crypto.subtle.sign('Ed25519', identity.privateKey, signed);
  return concatBytes(identity.publicKey, new Uint8Array(signature));
}

async function checkProof(
  role: Role,
  deviceId: string,
  transcript: Uint8Array,
  proof: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (proof.length !== PROOF_BYTES) return false;
  const publicKey = proof.slice(0, PUBLIC_KEY_BYTES);
  if ((await deviceIdFor(publicKey)) !== deviceId) return false;
  const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
  const signed = concatBytes(label(role), transcript);
  return crypto.subtle.verify('Ed25519', key, proof.slice(PUBLIC_KEY_BYTES), signed);
}

/**
 * Derives the keys from the new secret and the one the devices already share. Signatures here aren't
 * quantum-safe on their own; mixing in the shared secret means forging one isn't enough.
 */
async function deriveSession(
  role: Role,
  { sharedSecret }: HandshakeContext,
  handshake: {
    sessionId: Uint8Array<ArrayBuffer>;
    transcript: Uint8Array<ArrayBuffer>;
    secret: Uint8Array<ArrayBuffer>;
  },
): Promise<Established> {
  const input = await crypto.subtle.importKey(
    'raw',
    concatBytes(handshake.secret, sharedSecret),
    'HKDF',
    false,
    ['deriveBits', 'deriveKey'],
  );
  const hkdf = (name: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: handshake.transcript,
    info: label(name),
  });
  const aes = (name: string, usage: 'encrypt' | 'decrypt') =>
    crypto.subtle.deriveKey(hkdf(name), input, { name: 'AES-GCM', length: 256 }, false, [usage]);

  const outgoing = role === 'initiator' ? 'initiator to responder' : 'responder to initiator';
  const incoming = role === 'initiator' ? 'responder to initiator' : 'initiator to responder';
  const [sending, receiving, pairSecret] = await Promise.all([
    aes(outgoing, 'encrypt'),
    aes(incoming, 'decrypt'),
    crypto.subtle.deriveBits(hkdf('pair secret'), input, 256),
  ]);
  return {
    session: new Session(handshake.sessionId, { sending, receiving }, Date.now()),
    pairSecret: new Uint8Array(pairSecret),
  };
}
