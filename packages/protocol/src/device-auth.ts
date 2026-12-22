import { concatBytes, fromBase64Url, toBase64Url } from './encoding.js';

/** Works out a device's ID from its raw public signing key. */
export async function deviceIdFor(publicKey: Uint8Array<ArrayBuffer>): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', publicKey)));
}

/**
 * The bytes a device signs to prove its ID to a relay. They name the relay's host, so a relay can't
 * pass the challenge on to another relay and sign in there as the device.
 */
export function authBytes(host: string, deviceId: string, nonce: string): Uint8Array<ArrayBuffer> {
  const label = new TextEncoder().encode(`tippi-relay auth v1\0${host}\0`);
  return concatBytes(label, fromBase64Url(deviceId), fromBase64Url(nonce));
}
