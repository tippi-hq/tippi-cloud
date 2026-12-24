import { z } from 'zod';
import { concatBytes, fromBase64Url } from './encoding.js';

/** A random secret that a phone makes for one machine. Whoever holds it can wake the phone. */
export const WakeKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'expected 32 bytes as base64url');
export type WakeKey = z.infer<typeof WakeKey>;

/** Shows that a request comes from the real tippi app. */
const AppProof = z.discriminatedUnion('platform', [
  z.strictObject({
    platform: z.literal('ios'),
    /** The device token from Apple, in hex. */
    token: z.string().regex(/^[0-9a-f]{64,200}$/),
    /** App Attest's key ID and attestation, as base64. */
    keyId: z.base64().max(64),
    proof: z.base64().max(16_384),
  }),
  z.strictObject({
    platform: z.literal('android'),
    /** Firebase's installation ID for this copy of the app. */
    token: z.string().min(1).max(4096),
    /** Play Integrity's token. */
    proof: z.string().min(1).max(16_384),
  }),
]);

/** Lets whoever holds `key` wake this phone. */
export const RegisterPhone = z.intersection(z.object({ key: WakeKey }), AppProof);
export type RegisterPhone = z.infer<typeof RegisterPhone>;

export const WakeRequest = z.strictObject({ key: WakeKey });
export type WakeRequest = z.infer<typeof WakeRequest>;

/**
 * What the phone's system vouches for: this key and token, at this host. Using a proof again only
 * repeats the same registration, so it needs no challenge from the server.
 */
export async function registrationHash(
  host: string,
  { key, token }: { key: WakeKey; token: string },
): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const bytes = concatBytes(
    encoder.encode(`tippi wake v1\0${host}\0`),
    fromBase64Url(key),
    encoder.encode(token),
  );
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}
