import { fromBase64Url, toBase64Url } from '@tippi/relay-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCode } from '../src/cpace.js';
import { encodeEnvelope, Kind } from '../src/envelope.js';
import { createIdentity, DeviceLink } from '../src/index.js';
import { newTypedCode } from '../src/typed-code.js';
import { type Frame, relayThat } from './pretend-relay.js';

const stranger = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

async function connect() {
  const identity = await createIdentity();
  const onCodeUsed = vi.fn();
  const connectAgain = () =>
    DeviceLink.connect({
      identity,
      relayUrl: 'wss://relay.example.com',
      peers: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      onMessage: async () => {},
      onCodeUsed,
    });
  return { identity, onCodeUsed, connectAgain, link: await connectAgain() };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const sends = (frames: Frame[]) => frames.filter(({ type }) => type === 'send');

/** A guess at a code, as a relay would send it after making up a device. */
async function guessFor(showing: string) {
  const sessionId = crypto.getRandomValues(new Uint8Array(16));
  const { start } = await startCode({ code: newTypedCode(), typing: stranger, showing, sessionId });
  const payload = toBase64Url(encodeEnvelope({ kind: Kind.codeStart, sessionId, body: start }));
  return { type: 'message', from: stranger, payload };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a relay that wants to guess a typed code', () => {
  it('gets no guess at a code that was never shown', async () => {
    let guess: object = {};
    const frames = relayThat((frame, tell) => {
      if (frame.type !== 'publish') return;
      tell({ type: 'joined', peer: stranger, invite: frame.invite });
      tell(guess);
      tell({ type: 'error', id: frame.id, code: 'invite_taken' });
    });
    const { identity, link } = await connect();
    guess = await guessFor(identity.deviceId);
    await expect(link.createTypedCode()).rejects.toMatchObject({ code: 'invite_taken' });
    await settle();
    expect(sends(frames)).toEqual([]);
  });

  it("can't use a code without the device showing it finding out", async () => {
    let use = () => {};
    const frames = relayThat((frame, tell) => {
      tell({ type: 'ok', id: frame.id });
      if (frame.type !== 'publish') return;
      use = () => tell({ type: 'joined', peer: stranger, invite: frame.invite });
    });
    const { link, onCodeUsed } = await connect();
    await link.createTypedCode();
    expect(onCodeUsed).not.toHaveBeenCalled();
    use();
    use();
    expect(onCodeUsed).toHaveBeenCalledTimes(1);
    expect(sends(frames)).toEqual([]);
  });

  it('gets no answer when pairing is cancelled while one is being worked out', async () => {
    let use = async () => {};
    const frames = relayThat((frame, tell) => {
      tell({ type: 'ok', id: frame.id });
      if (frame.type !== 'publish') return;
      use = async () => {
        const guess = await guessFor(identity.deviceId);
        tell({ type: 'joined', peer: stranger, invite: frame.invite });
        tell(guess);
      };
    });
    const { identity, link } = await connect();
    await link.createTypedCode();
    await use();
    await link.cancelPairing();
    await settle();
    expect(sends(frames)).toEqual([]);
  });

  it('gets one try when the same code is typed again, even after a new connection', async () => {
    const wrongAnswer = toBase64Url(crypto.getRandomValues(new Uint8Array(64)));
    const frames = relayThat((frame, tell) => {
      if (frame.type === 'find') return tell({ type: 'found', id: frame.id, host: stranger });
      tell({ type: 'ok', id: frame.id });
      if (frame.type !== 'send') return;
      const sessionId = fromBase64Url(String(frame.payload)).slice(2, 18);
      const body = fromBase64Url(wrongAnswer);
      const payload = toBase64Url(encodeEnvelope({ kind: Kind.codeAnswer, sessionId, body }));
      tell({ type: 'message', from: stranger, payload });
    });
    const { link, connectAgain } = await connect();
    await expect(link.pair('H0ST-1LE5')).rejects.toMatchObject({ code: 'pairing_code_wrong' });
    link.close();
    const again = await connectAgain();
    for (const each of [link, again]) {
      await expect(each.pair('host ile5')).rejects.toMatchObject({ code: 'invite_invalid' });
    }
    expect(sends(frames)).toHaveLength(1);
  });
});

describe('pairing with a typed code ends at once', () => {
  it('when the connection drops', async () => {
    relayThat((frame, tell, end) => {
      if (frame.type === 'find') return tell({ type: 'found', id: frame.id, host: stranger });
      tell({ type: 'ok', id: frame.id });
      if (frame.type === 'send') setTimeout(end, 20);
    });
    const { link } = await connect();
    await expect(link.pair('DR0P-PED1')).rejects.toMatchObject({ code: 'closed' });
  });

  it('when the other device unpairs', async () => {
    relayThat((frame, tell) => {
      if (frame.type === 'find') return tell({ type: 'found', id: frame.id, host: stranger });
      tell({ type: 'ok', id: frame.id });
      if (frame.type === 'send') tell({ type: 'unpaired', peer: stranger });
    });
    const { link } = await connect();
    await expect(link.pair('G0NE-AWAY')).rejects.toMatchObject({ code: 'not_paired' });
  });
});
