/** What the vectors are built from. Written from docs/protocol.md, not taken from the client. */
import { createCipheriv, createHash, createPrivateKey, hkdfSync, sign } from 'node:crypto';

export const utf8 = (text: string) => Buffer.from(text, 'utf8');
export const join = (...parts: Uint8Array[]) => Buffer.concat(parts);
export const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
export const sha256 = (...parts: Uint8Array[]) =>
  createHash('sha256')
    .update(join(...parts))
    .digest();
/** Bytes that look random but are the same every time. */
export const fixed = (name: string, length: number) =>
  Buffer.from(hkdfSync('sha256', utf8(name), '', 'tippi test vectors', length));
export const flip = (bytes: Uint8Array, index: number) => {
  const changed = Buffer.from(bytes);
  changed.writeUInt8(changed.readUInt8(index) ^ 1, index);
  return changed;
};

export const KIND = { hello: 1, reply: 2, finish: 3, welcome: 4, record: 5, reset: 6 };
export const CIPHERTEXT_BYTES = 1120;
export const HEADER_BYTES = 18;

export function device(name: string) {
  const seed = fixed(name, 32);
  const pkcs8 = join(Buffer.from('302e020100300506032b657004220420', 'hex'), seed);
  const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const publicKey = Buffer.from(privateKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  const id = sha256(publicKey);
  return { seed, publicKey, id, sign: (bytes: Uint8Array) => sign(null, bytes, privateKey) };
}
export type Device = ReturnType<typeof device>;

export const envelope = (kind: number, sessionId: Uint8Array, body: Uint8Array) =>
  join(Uint8Array.of(1, kind), sessionId, body);

export function seal(
  kind: number,
  key: Uint8Array,
  sessionId: Uint8Array,
  counter: number,
  plain: Buffer,
) {
  const position = Buffer.alloc(8);
  position.writeBigUInt64BE(BigInt(counter));
  const cipher = createCipheriv('aes-256-gcm', key, join(Buffer.alloc(4), position));
  cipher.setAAD(envelope(kind, sessionId, Buffer.alloc(0)));
  const sealed = join(cipher.update(plain), cipher.final(), cipher.getAuthTag());
  return envelope(kind, sessionId, join(position, sealed));
}

export const prove = (role: 'initiator' | 'responder', from: Device, transcript: Uint8Array) =>
  join(from.publicKey, from.sign(join(utf8(`tippi v1 ${role}\0`), transcript)));

export const refusals = (all: [string, Uint8Array][]) =>
  all.map(([why, bytes]) => ({ why, envelope: text(bytes) }));
