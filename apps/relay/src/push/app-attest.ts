import { X509Certificate } from 'node:crypto';
import { decodeCBOR } from '@levischuck/tiny-cbor';
import { concatBytes } from '@tippi/relay-protocol';
import { z } from 'zod';
import { APP_ID } from './env.js';

/** Apple App Attestation Root CA, from https://www.apple.com/certificateauthority/. */
export const APPLE_ROOT = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`;

const isBytes = (value: unknown): value is Uint8Array<ArrayBuffer> => value instanceof Uint8Array;
const Bytes = z.custom<Uint8Array<ArrayBuffer>>(isBytes);
const Attestation = z.object({
  fmt: z.literal('apple-appattest'),
  attStmt: z.object({ x5c: z.tuple([Bytes, Bytes]) }),
  authData: Bytes,
});

/** Where things are in the authenticator data, which starts with parts of a fixed length. */
const APP_HASH = [0, 32] as const;
const COUNTER = [33, 37] as const;
const ENVIRONMENT = [37, 53] as const;
const KEY_ID_LENGTH = [53, 55] as const;
const KEY_ID = [55, 87] as const;

/** The extension 1.2.840.113635.100.8.2 and the wrapping of its one value, up to the 32 bytes. */
const NONCE_EXTENSION = Uint8Array.from([
  0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x08, 0x02, 0x04, 0x26, 0x30, 0x24, 0xa1,
  0x22, 0x04, 0x20,
]);
/** An uncompressed P-256 key, which is how a certificate holds it: at the end of what names it. */
const UNCOMPRESSED_KEY_BYTES = 65;

const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const isSame = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, at) => byte === b[at]);
const text = (value: string) => new TextEncoder().encode(value);

/**
 * Checks Apple's word that a key was made by our app on a real iPhone, for exactly this `hash`. The
 * steps are Apple's own, from "Validating apps that connect to your server". Returns which of Apple's
 * two environments the app was built for, or undefined if anything is wrong.
 */
export async function attestedEnvironment(
  teamId: string,
  { keyId, proof }: { keyId: Uint8Array; proof: Uint8Array<ArrayBuffer> },
  hash: Uint8Array,
  { appId = APP_ID, root = APPLE_ROOT, now = Date.now() } = {},
): Promise<'production' | 'development' | undefined> {
  const attestation = decode(proof);
  if (!attestation) return undefined;
  const { authData } = attestation;
  const leaf = verifiedLeaf(attestation.attStmt.x5c, root, now);
  if (!leaf) return undefined;

  const nonce = await sha256(concatBytes(authData, hash));
  if (!contains(new Uint8Array(leaf.raw), concatBytes(NONCE_EXTENSION, nonce))) return undefined;

  const publicKey = leaf.publicKey.export({ format: 'der', type: 'spki' });
  const point = new Uint8Array(publicKey.subarray(-UNCOMPRESSED_KEY_BYTES));
  if (!isSame(await sha256(point), keyId)) return undefined;

  const at = ([start, end]: readonly [number, number]) => authData.subarray(start, end);
  const isOurs =
    isSame(at(APP_HASH), await sha256(text(`${teamId}.${appId}`))) &&
    isSame(at(COUNTER), new Uint8Array(4)) &&
    isSame(at(KEY_ID_LENGTH), Uint8Array.of(0, 32)) &&
    isSame(at(KEY_ID), keyId);
  if (!isOurs) return undefined;
  if (isSame(at(ENVIRONMENT), text('appattest\0\0\0\0\0\0\0'))) return 'production';
  return isSame(at(ENVIRONMENT), text('appattestdevelop')) ? 'development' : undefined;
}

function decode(proof: Uint8Array<ArrayBuffer>) {
  try {
    // Its maps are `Map`s, which the schema can't read.
    return Attestation.safeParse(plain(decodeCBOR(proof))).data;
  } catch {
    // Not CBOR, so not an attestation.
    return undefined;
  }
}

function plain(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries([...value].map(([key, each]) => [String(key), plain(each)]));
  }
  return Array.isArray(value) ? value.map(plain) : value;
}

/** The certificate made for the app's key, if an unbroken chain leads from it to Apple. */
function verifiedLeaf(chain: Uint8Array[], root: string, now: number): X509Certificate | undefined {
  try {
    const [leaf, ...issuers] = [...chain, root].map((each) => new X509Certificate(each));
    let issued = leaf;
    for (const issuer of issuers) {
      const isValid = Date.parse(issuer.validFrom) <= now && now <= Date.parse(issuer.validTo);
      if (!isValid || !issuer.ca || !issued?.checkIssued(issuer)) return undefined;
      if (!issued.verify(issuer.publicKey)) return undefined;
      issued = issuer;
    }
    if (!leaf || Date.parse(leaf.validFrom) > now || now > Date.parse(leaf.validTo))
      return undefined;
    return leaf;
  } catch {
    // Not a certificate.
    return undefined;
  }
}

function contains(all: Uint8Array, part: Uint8Array): boolean {
  for (let at = 0; at + part.length <= all.length; at++) {
    if (isSame(all.subarray(at, at + part.length), part)) return true;
  }
  return false;
}
