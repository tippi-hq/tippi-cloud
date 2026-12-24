import { encodeCBOR } from '@levischuck/tiny-cbor';
import { concatBytes } from '@tippi/relay-protocol';

type Bytes = Uint8Array<ArrayBuffer>;
const text = (value: string) => new TextEncoder().encode(value);
const sha256 = async (bytes: Bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

/** One value as certificates write it: what it is, how long it is, and its bytes. */
function der(tag: number, ...parts: Bytes[]): Bytes {
  const body = concatBytes(...parts);
  const { length } = body;
  const long = length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  const size = length < 128 ? [length] : long;
  return concatBytes(Uint8Array.of(tag, ...size), body);
}
const sequence = (...parts: Bytes[]) => der(0x30, ...parts);
/** A positive number: no zeros in front, but for the one without which it would read as negative. */
function integer(bytes: Bytes): Bytes {
  const digits = bytes.slice(bytes.findIndex((byte) => byte > 0));
  return der(0x02, Uint8Array.from((digits[0] ?? 0) > 127 ? [0] : []), digits);
}
const ECDSA_SHA256 = sequence(der(0x06, Uint8Array.of(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2)));
const IS_CA = sequence(
  der(0x06, Uint8Array.of(0x55, 0x1d, 0x13)),
  der(0x01, Uint8Array.of(0xff)),
  der(0x04, sequence(der(0x01, Uint8Array.of(0xff)))),
);

const P256 = { name: 'ECDSA', namedCurve: 'P-256' };
export const makeKeys = async () =>
  (await crypto.subtle.generateKey(P256, true, ['sign', 'verify'])) as CryptoKeyPair;

const name = (value: string) =>
  sequence(der(0x31, sequence(der(0x06, Uint8Array.of(0x55, 4, 3)), der(0x0c, text(value)))));

async function certificate(
  names: { of: string; by: string },
  keys: { of: CryptoKeyPair; by: CryptoKeyPair },
  extension: Bytes,
): Promise<Bytes> {
  const spki = (await crypto.subtle.exportKey('spki', keys.of.publicKey)) as ArrayBuffer;
  const signed = sequence(
    der(0xa0, der(0x02, Uint8Array.of(2))),
    integer(Uint8Array.of(1)),
    ECDSA_SHA256,
    name(names.by),
    sequence(der(0x17, text('250101000000Z')), der(0x17, text('450101000000Z'))),
    name(names.of),
    new Uint8Array(spki),
    der(0xa3, sequence(extension)),
  );
  const how = { name: 'ECDSA', hash: 'SHA-256' };
  const signature = new Uint8Array(await crypto.subtle.sign(how, keys.by.privateKey, signed));
  const pair = sequence(integer(signature.slice(0, 32)), integer(signature.slice(32)));
  return sequence(signed, ECDSA_SHA256, der(0x03, Uint8Array.of(0), pair));
}

/** SHA-256 of the key's point, which is what App Attest calls the key's ID. */
export async function idOf(keys: CryptoKeyPair): Promise<Bytes> {
  const point = (await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer;
  return sha256(new Uint8Array(point));
}

/**
 * An attestation that is right in every way, from a root of our own. `change` makes one thing wrong
 * and leaves the rest right, so that only the check for that thing can refuse it.
 */
export async function makeAttestation(
  app: string,
  hash: Bytes,
  change: { counter?: number; keyIdInside?: Bytes; rootThatSigns?: CryptoKeyPair } = {},
) {
  const [root, issuer, phone] = await Promise.all([makeKeys(), makeKeys(), makeKeys()]);
  const keyId = await idOf(phone);
  const authData = concatBytes(
    await sha256(text(app)),
    Uint8Array.of(0x40, 0, 0, 0, change.counter ?? 0),
    text('appattestdevelop'),
    Uint8Array.of(0, 32),
    change.keyIdInside ?? keyId,
  );
  const nonce = await sha256(concatBytes(authData, hash));
  const nonceExtension = sequence(
    der(0x06, Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 8, 2)),
    der(0x04, sequence(der(0xa1, der(0x04, nonce)))),
  );
  const signer = change.rootThatSigns ?? root;
  const x5c = [
    await certificate({ of: 'Phone', by: 'CA' }, { of: phone, by: issuer }, nonceExtension),
    await certificate({ of: 'CA', by: 'Root' }, { of: issuer, by: signer }, IS_CA),
  ];
  const itself = await certificate({ of: 'Root', by: 'Root' }, { of: root, by: root }, IS_CA);
  const pem = btoa(String.fromCharCode(...itself)).replace(/.{64}/g, '$&\n');
  const proof = encodeCBOR(
    new Map<string, string | Uint8Array | Map<string, Uint8Array[]>>([
      ['fmt', 'apple-appattest'],
      ['attStmt', new Map([['x5c', x5c]])],
      ['authData', authData],
    ]),
  );
  return {
    keyId,
    proof: new Uint8Array(proof),
    root: `-----BEGIN CERTIFICATE-----\n${pem}\n-----END CERTIFICATE-----`,
  };
}
