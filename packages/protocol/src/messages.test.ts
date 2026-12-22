import { describe, expect, it } from 'vitest';
import { fromBase64Url, toBase64Url } from './encoding.js';
import { MAX_FRAME_CHARS, MAX_PAYLOAD_BYTES } from './limits.js';
import { ClientFrame, parseFrame } from './messages.js';

const device = toBase64Url(new Uint8Array(32).fill(7));
const send = (payload: string) => JSON.stringify({ type: 'send', id: 1, to: device, payload });

describe('base64url', () => {
  it('round-trips every byte value', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
  });

  it.each(['a+b/', 'QUJD=', 'A', 'QR'])('rejects %s, which is not how any bytes encode', (text) => {
    expect(() => fromBase64Url(text)).toThrow();
  });
});

describe('client frames', () => {
  it('accepts a payload at the limit, inside the frame limit', () => {
    const frame = send(toBase64Url(new Uint8Array(MAX_PAYLOAD_BYTES)));
    expect(parseFrame(ClientFrame, frame)?.type).toBe('send');
    expect(frame.length).toBeLessThanOrEqual(MAX_FRAME_CHARS);
  });

  it('rejects a payload one byte over the limit', () => {
    const frame = send(toBase64Url(new Uint8Array(MAX_PAYLOAD_BYTES + 1)));
    expect(parseFrame(ClientFrame, frame)).toBeUndefined();
  });

  it.each([
    ['an empty payload', send('')],
    ['text that is not JSON', '{'],
    ['an unknown type', '{"type":"shutdown"}'],
    ['a short device ID', '{"type":"unpair","id":1,"peer":"AAAA"}'],
    ['an extra field', `{"type":"unpair","id":1,"peer":"${device}","as":"admin"}`],
    ['a binary frame', new ArrayBuffer(4)],
  ])('rejects %s', (_name, frame) => {
    expect(parseFrame(ClientFrame, frame)).toBeUndefined();
  });
});
