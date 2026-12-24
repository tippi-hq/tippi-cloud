import { fromBase64Url, toBase64Url } from '@tippi/relay-protocol';
import { expect, vi } from 'vitest';
import { decodeEnvelope } from '../src/envelope.js';
import { Initiator, Purpose } from '../src/handshake.js';
import { createIdentity } from '../src/index.js';
import { parsePairingCode } from '../src/pairing-code.js';
import { connect, relayThat, sends } from './pretend-relay.js';

/** A device showing a QR code, and another one that used it and starts handshakes by hand. */
export async function scanned() {
  let tell = (_frame: object) => {};
  /** Requests the relay leaves unanswered. */
  const withheld = new Set<string>();
  const frames = relayThat((frame, reply) => {
    tell = reply;
    if (!withheld.has(frame.type)) tell({ type: 'ok', id: frame.id });
  });
  const device = await connect();
  const guest = await createIdentity();
  const peer = guest.deviceId;
  const useCode = async () => {
    const secret = parsePairingCode(await device.link.createPairingCode())?.secret;
    if (!secret) throw new Error('The code can’t be read');
    tell({ type: 'joined', peer, invite: frames.at(-1)?.invite });
    return secret;
  };
  const say = (bytes: Uint8Array) =>
    tell({ type: 'message', from: peer, payload: toBase64Url(bytes) });
  const start = (sharedSecret: Uint8Array<ArrayBuffer>) =>
    Initiator.start({
      identity: guest,
      peer: device.identity.deviceId,
      purpose: Purpose.pairing,
      sharedSecret,
    });
  /** Goes as far as the last message, which it returns. */
  const handshake = async (secret: Uint8Array<ArrayBuffer>) => {
    const initiator = await start(secret);
    say(initiator.hello());
    await vi.waitFor(() => expect(sends(frames)).toHaveLength(1));
    const reply = decodeEnvelope(fromBase64Url(String(sends(frames)[0]?.payload)));
    const finish = reply && (await initiator.finish(reply));
    if (!finish) throw new Error('The reply is wrong');
    return finish;
  };
  const hello = async (secret: Uint8Array<ArrayBuffer>) => say((await start(secret)).hello());
  return {
    ...device,
    frames,
    withheld,
    peer,
    useCode,
    say,
    handshake,
    hello,
    tell: (f: object) => tell(f),
  };
}
