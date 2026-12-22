import { deviceIdFor, fromBase64Url, toBase64Url } from '@tippi/relay-protocol';

/** A device's long-term signing key and the ID that follows from it. */
export interface Identity {
  readonly deviceId: string;
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly privateKey: CryptoKey;
}

/** Makes a new identity. A device does this once and keeps it. */
export async function createIdentity(): Promise<Identity> {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  return identityFrom(pair.privateKey, pair.publicKey);
}

/** Turns an identity into text to keep in the device's secure storage. This text is a secret. */
export async function exportIdentity(identity: Identity): Promise<string> {
  const privateKey = new Uint8Array(await crypto.subtle.exportKey('pkcs8', identity.privateKey));
  return JSON.stringify({
    privateKey: toBase64Url(privateKey),
    publicKey: toBase64Url(identity.publicKey),
  });
}

/** Restores an identity from the text `exportIdentity` made. Throws if that text is damaged. */
export async function importIdentity(text: string): Promise<Identity> {
  const saved: Record<string, unknown> = JSON.parse(text);
  if (typeof saved.privateKey !== 'string' || typeof saved.publicKey !== 'string') {
    throw new TypeError('Not a saved identity');
  }
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey('pkcs8', fromBase64Url(saved.privateKey), 'Ed25519', true, ['sign']),
    crypto.subtle.importKey('raw', fromBase64Url(saved.publicKey), 'Ed25519', true, ['verify']),
  ]);
  const probe = crypto.getRandomValues(new Uint8Array(32));
  const signature = await crypto.subtle.sign('Ed25519', privateKey, probe);
  if (!(await crypto.subtle.verify('Ed25519', publicKey, signature, probe))) {
    throw new TypeError("The saved identity's keys don't belong together");
  }
  return identityFrom(privateKey, publicKey);
}

async function identityFrom(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Identity> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
  return { deviceId: await deviceIdFor(raw), publicKey: raw, privateKey };
}
