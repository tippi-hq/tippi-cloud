import { toBase64Url } from '@tippi/relay-protocol';

/** Digits and capital letters, without the ones that look like others: I, L, O and U. */
const CHARACTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PART_LENGTH = 4;

/** A pairing code short enough to type. */
export interface TypedCode {
  /** How the relay finds the device showing the code. */
  readonly name: string;
  /** What the relay must never see. */
  readonly secret: string;
}

export function newTypedCode(): TypedCode {
  // 32 characters, so 5 random bits pick one and all are equally likely.
  const part = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(PART_LENGTH)), (byte) =>
      CHARACTERS.charAt(byte & 31),
    ).join('');
  return { name: part(), secret: part() };
}

/** Writes a code the way people read it: K7QM-4XTP. */
export function formatTypedCode({ name, secret }: TypedCode): string {
  return `${name}-${secret}`;
}

/** Reads what someone typed. Returns undefined if it can't be a code. */
export function parseTypedCode(text: string): TypedCode | undefined {
  const characters = text
    .replace(/[\s\p{Dash_Punctuation}]/gu, '')
    // Only these, because upper-casing other letters differs between languages: ß becomes SS.
    .replace(/[a-z]/g, (letter) => letter.toUpperCase())
    .replaceAll('O', '0')
    .replace(/[IL]/g, '1');
  const valid = [...characters].every((character) => CHARACTERS.includes(character));
  if (characters.length !== 2 * PART_LENGTH || !valid) return undefined;
  return { name: characters.slice(0, PART_LENGTH), secret: characters.slice(PART_LENGTH) };
}

/** The ID the relay knows a typed code by. It says nothing about the secret half. */
export async function inviteIdForName(name: string): Promise<string> {
  const encoder = new TextEncoder();
  const input = await crypto.subtle.importKey('raw', encoder.encode(name), 'HKDF', false, [
    'deriveBits',
  ]);
  const info = encoder.encode('tippi v2 code name\0');
  const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info };
  return toBase64Url(new Uint8Array(await crypto.subtle.deriveBits(params, input, 256)));
}
