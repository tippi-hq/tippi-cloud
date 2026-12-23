import { concatBytes, MAX_PAYLOAD_BYTES } from '@tippi/relay-protocol';

export const Kind = {
  hello: 1,
  reply: 2,
  finish: 3,
  welcome: 4,
  record: 5,
  reset: 6,
  codeStart: 7,
  codeAnswer: 8,
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];
const KINDS: ReadonlySet<number> = new Set(Object.values(Kind));

/** The protocol version that brought each kind. Changing how one works needs a new version. */
const versionOf = (kind: number) => (kind >= Kind.codeStart ? 2 : 1);

const SESSION_ID_BYTES = 16;
export const HEADER_BYTES = 2 + SESSION_ID_BYTES;

/** What the relay carries between two devices: a version, a kind, a session ID and a body. */
export interface Envelope {
  readonly kind: Kind;
  readonly sessionId: Uint8Array<ArrayBuffer>;
  readonly body: Uint8Array<ArrayBuffer>;
}

export function newSessionId(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(SESSION_ID_BYTES));
}

export function encodeHeader(kind: Kind, sessionId: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(Uint8Array.of(versionOf(kind), kind), sessionId);
}

export function encodeEnvelope({ kind, sessionId, body }: Envelope): Uint8Array<ArrayBuffer> {
  return concatBytes(encodeHeader(kind, sessionId), body);
}

/** Reads an envelope. Returns undefined if it is malformed or from a version this build lacks. */
export function decodeEnvelope(bytes: Uint8Array<ArrayBuffer>): Envelope | undefined {
  if (bytes.length < HEADER_BYTES || bytes.length > MAX_PAYLOAD_BYTES) return undefined;
  const kind = bytes[1] ?? 0;
  if (!KINDS.has(kind) || bytes[0] !== versionOf(kind)) return undefined;
  return {
    kind: kind as Kind,
    sessionId: bytes.slice(2, HEADER_BYTES),
    body: bytes.slice(HEADER_BYTES),
  };
}
