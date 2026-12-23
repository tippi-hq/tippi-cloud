import { z } from 'zod';
import { fromBase64Url } from './encoding.js';
import { MAX_PAYLOAD_BYTES } from './limits.js';

function base64UrlBytes(accepts: (length: number) => boolean) {
  return z.string().refine((text) => {
    try {
      return accepts(fromBase64Url(text).length);
    } catch {
      return false;
    }
  }, 'Not base64url of the right length');
}

const bytes = (length: number) => base64UrlBytes((actual) => actual === length);

/** A device's ID: the SHA-256 of its public signing key. */
export const DeviceId = bytes(32);
/** A pairing code's ID. It is derived from the code, but never from all of a typed one. */
export const InviteId = bytes(32);
const Payload = base64UrlBytes((length) => length > 0 && length <= MAX_PAYLOAD_BYTES);
const RequestId = z.int().nonnegative();

/** What a device sends to the relay. */
export const ClientFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('auth'), publicKey: bytes(32), signature: bytes(64) }),
  z.strictObject({ type: z.literal('invite'), id: RequestId, invite: InviteId }),
  z.strictObject({ type: z.literal('join'), id: RequestId, host: DeviceId, invite: InviteId }),
  z.strictObject({ type: z.literal('publish'), id: RequestId, invite: InviteId }),
  z.strictObject({ type: z.literal('find'), id: RequestId, invite: InviteId }),
  z.strictObject({ type: z.literal('confirm'), id: RequestId, peer: DeviceId }),
  z.strictObject({ type: z.literal('unpair'), id: RequestId, peer: DeviceId }),
  z.strictObject({ type: z.literal('send'), id: RequestId, to: DeviceId, payload: Payload }),
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

/** Why the relay refused a request. */
export const RelayErrorCode = z.enum([
  'offline',
  'not_paired',
  'invite_invalid',
  'invite_taken',
  'too_many_invites',
  'too_many_finds',
  'too_many_peers',
]);
export type RelayErrorCode = z.infer<typeof RelayErrorCode>;

/** What the relay sends to a device. */
export const RelayFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('challenge'), nonce: bytes(32) }),
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('ok'), id: RequestId }),
  z.strictObject({ type: z.literal('found'), id: RequestId, host: DeviceId }),
  z.strictObject({ type: z.literal('error'), id: RequestId, code: RelayErrorCode }),
  z.strictObject({ type: z.literal('joined'), peer: DeviceId, invite: InviteId }),
  z.strictObject({ type: z.literal('message'), from: DeviceId, payload: Payload }),
  z.strictObject({ type: z.literal('unpaired'), peer: DeviceId }),
]);
export type RelayFrame = z.infer<typeof RelayFrame>;

/** Why the relay closed a connection. */
export const CloseCode = {
  replaced: 4001,
  authFailed: 4002,
  badFrame: 4003,
  rateLimited: 4004,
} as const;

/**
 * The WebSocket subprotocol. A device offers it together with its ID, which stays out of the URL
 * because proxies log URLs.
 */
export const SUBPROTOCOL = 'tippi-relay.v1';

/** Parses a WebSocket text frame. Returns undefined for anything that isn't a valid message. */
export function parseFrame<T>(schema: z.ZodType<T>, raw: unknown): T | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return schema.safeParse(JSON.parse(raw)).data;
  } catch {
    return undefined;
  }
}
