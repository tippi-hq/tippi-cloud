import { DeviceId, fromBase64Url, toBase64Url } from '@tippi/relay-protocol';

const SECRET_BYTES = 32;

/** What a pairing code tells the device that scans it. */
export interface PairingCode {
  readonly relayUrl: string;
  /** The device showing the code. Its ID is the fingerprint of its key. */
  readonly host: string;
  readonly secret: Uint8Array<ArrayBuffer>;
}

export function newPairingSecret(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
}

/** Writes a pairing code as the text of a QR code. Anyone who sees it can pair, once. */
export function formatPairingCode({ relayUrl, host, secret }: PairingCode): string {
  const params = new URLSearchParams({
    v: '1',
    relay: relayUrl,
    host,
    secret: toBase64Url(secret),
  });
  return `tippi://pair?${params}`;
}

/** Reads a scanned pairing code. Returns undefined if it isn't a valid one. */
export function parsePairingCode(text: string): PairingCode | undefined {
  const prefix = 'tippi://pair?';
  if (!text.startsWith(prefix)) return undefined;
  const params = new URLSearchParams(text.slice(prefix.length));
  const relayUrl = params.get('relay') ?? '';
  const host = DeviceId.safeParse(params.get('host')).data;
  if (params.get('v') !== '1' || !host || !URL.canParse(relayUrl)) return undefined;
  try {
    const secret = fromBase64Url(params.get('secret') ?? '');
    return secret.length === SECRET_BYTES ? { relayUrl, host, secret } : undefined;
  } catch {
    return undefined;
  }
}

/** The ID the relay knows a pairing code by. The relay can't work out the secret from it. */
export async function inviteIdFor(secret: Uint8Array<ArrayBuffer>): Promise<string> {
  const input = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const info = new TextEncoder().encode('tippi v1 invite id\0');
  const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info };
  return toBase64Url(new Uint8Array(await crypto.subtle.deriveBits(params, input, 256)));
}
