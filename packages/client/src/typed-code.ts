import { toBase64Url } from '@tippi/relay-protocol';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** Random bytes from here on are left out, or the first letters would come up more often. */
const BYTE_LIMIT = 256 - (256 % LETTERS.length);
/** Long enough that a stranger can't go through all the names while a code is open. */
const NAME_LENGTH = 6;
const SECRET_LENGTH = 4;
const CODE_LENGTH = NAME_LENGTH + SECRET_LENGTH;

/** A pairing code short enough to type. */
export interface TypedCode {
  /** How the relay finds the device showing the code. */
  readonly name: string;
  /** What the relay must never see. */
  readonly secret: string;
}

export function newTypedCode(): TypedCode {
  let letters = '';
  while (letters.length < CODE_LENGTH) {
    const [byte = BYTE_LIMIT] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < BYTE_LIMIT) letters += LETTERS.charAt(byte % LETTERS.length);
  }
  return split(letters);
}

/** Writes a code the way people read it: KQOMX-WITPB. */
export function formatTypedCode({ name, secret }: TypedCode): string {
  const letters = name + secret;
  return `${letters.slice(0, CODE_LENGTH / 2)}-${letters.slice(CODE_LENGTH / 2)}`;
}

/** Reads what someone typed. Returns undefined if it can't be a code. */
export function parseTypedCode(text: string): TypedCode | undefined {
  const letters = text
    .replace(/[\s\p{Dash_Punctuation}]/gu, '')
    // Only these, because upper-casing other letters differs between languages: ß becomes SS.
    .replace(/[a-z]/g, (letter) => letter.toUpperCase())
    .replaceAll('0', 'O')
    .replaceAll('1', 'I');
  const valid = [...letters].every((letter) => LETTERS.includes(letter));
  return letters.length === CODE_LENGTH && valid ? split(letters) : undefined;
}

function split(letters: string): TypedCode {
  return { name: letters.slice(0, NAME_LENGTH), secret: letters.slice(NAME_LENGTH) };
}

/** The ID the relay knows a typed code by. It says nothing about the secret. */
export async function inviteIdForName(name: string): Promise<string> {
  const encoder = new TextEncoder();
  const input = await crypto.subtle.importKey('raw', encoder.encode(name), 'HKDF', false, [
    'deriveBits',
  ]);
  const info = encoder.encode('tippi v2 code name\0');
  const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info };
  return toBase64Url(new Uint8Array(await crypto.subtle.deriveBits(params, input, 256)));
}
