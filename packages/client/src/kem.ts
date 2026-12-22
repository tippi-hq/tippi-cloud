/**
 * X-Wing key exchange: X25519 combined with ML-KEM-768, so an attacker has to break both. This is
 * Node's built-in version, which Web Crypto calls MLKEM768-X25519.
 */
const ALGORITHM = 'MLKEM768-X25519';

export const KEM_PUBLIC_KEY_BYTES = 1216;
export const KEM_CIPHERTEXT_BYTES = 1120;

export interface KemKeyPair {
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly privateKey: CryptoKey;
}

type Bytes = Uint8Array<ArrayBuffer>;

// TypeScript's Web Crypto types don't cover key encapsulation yet.
interface KemCrypto {
  generateKey(name: string, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
  importKey(
    format: 'raw-public',
    key: Bytes,
    name: string,
    extractable: boolean,
    usages: string[],
  ): Promise<CryptoKey>;
  exportKey(format: 'raw-public', key: CryptoKey): Promise<ArrayBuffer>;
  encapsulateBits(
    name: string,
    publicKey: CryptoKey,
  ): Promise<{ ciphertext: ArrayBuffer; sharedKey: ArrayBuffer }>;
  decapsulateBits(name: string, privateKey: CryptoKey, ciphertext: Bytes): Promise<ArrayBuffer>;
}
const subtle = crypto.subtle as unknown as KemCrypto;

/** Makes a one-time key pair for a single handshake. The private key can't be exported. */
export async function generateKemKeyPair(): Promise<KemKeyPair> {
  const pair = await subtle.generateKey(ALGORITHM, false, ['encapsulateBits', 'decapsulateBits']);
  const publicKey = new Uint8Array(await subtle.exportKey('raw-public', pair.publicKey));
  return { publicKey, privateKey: pair.privateKey };
}

/** Makes a shared secret, and the ciphertext that lets the key's owner work it out too. */
export async function encapsulate(publicKey: Uint8Array<ArrayBuffer>) {
  const key = await subtle.importKey('raw-public', publicKey, ALGORITHM, true, ['encapsulateBits']);
  const { ciphertext, sharedKey } = await subtle.encapsulateBits(ALGORITHM, key);
  return { ciphertext: new Uint8Array(ciphertext), secret: new Uint8Array(sharedKey) };
}

/** Works out the shared secret from the ciphertext. */
export async function decapsulate(
  privateKey: CryptoKey,
  ciphertext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle.decapsulateBits(ALGORITHM, privateKey, ciphertext));
}
