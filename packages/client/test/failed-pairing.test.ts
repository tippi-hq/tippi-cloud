import { fromBase64Url, toBase64Url } from '@tippi/relay-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeEnvelope, encodeEnvelope, Kind } from '../src/envelope.js';
import { Initiator, Purpose } from '../src/handshake.js';
import { createIdentity } from '../src/index.js';
import { parsePairingCode } from '../src/pairing-code.js';
import { connect, guessFor, relayThat, sends, settle, stranger } from './pretend-relay.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a device that used a code and can’t pair', () => {
  /** A device showing a typed code, which a stranger then uses. */
  async function used() {
    let tell = (_frame: object) => {};
    let end = () => {};
    /** Requests the relay leaves unanswered. */
    const withheld = new Set<string>();
    const frames = relayThat((frame, reply, close) => {
      tell = reply;
      end = close;
      if (!withheld.has(frame.type)) tell({ type: 'ok', id: frame.id });
    });
    const device = await connect();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const useCode = async () => {
      await device.link.createTypedCode();
      tell({ type: 'joined', peer: stranger, invite: frames.at(-1)?.invite });
    };
    await useCode();
    expect(device.onCodeUsed).toHaveBeenCalledTimes(1);
    const unpaired = () => frames.filter(({ type }) => type === 'unpair').map(({ peer }) => peer);
    return {
      ...device,
      frames,
      withheld,
      unpaired,
      useCode,
      tell: (frame: object) => tell(frame),
      end: () => end(),
    };
  }

  it('is reported once, and kept out, when its guess was wrong', async () => {
    const { identity, told, frames, unpaired, tell } = await used();
    tell(await guessFor(identity.deviceId));
    await vi.waitFor(() => expect(sends(frames)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(told).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told).toEqual([`failed ${stranger}`]);
    expect(unpaired()).toEqual([stranger]);
  });

  it('is kept out at once when its guess is no guess at all', async () => {
    const { told, unpaired, tell } = await used();
    const sessionId = new Uint8Array(16);
    const envelope = { kind: Kind.codeStart, sessionId, body: new Uint8Array(32) };
    tell({ type: 'message', from: stranger, payload: toBase64Url(encodeEnvelope(envelope)) });
    await vi.waitFor(() => expect(told).toEqual([`failed ${stranger}`]), 1000);
    expect(unpaired()).toEqual([stranger]);
  });

  it('is reported when it gives up, or the connection drops', async () => {
    const first = await used();
    first.tell({ type: 'unpaired', peer: stranger });
    await vi.waitFor(() => expect(first.told).toHaveLength(2));
    expect(first.told).toEqual([`failed ${stranger}`, `unpaired ${stranger}`]);
    vi.useRealTimers();
    const second = await used();
    second.end();
    expect(second.told).toEqual([`failed ${stranger}`, 'closed']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([first.told.length, second.told.length]).toEqual([2, 2]);
  });

  it('is still reported when the relay says again that it used the code', async () => {
    const { frames, told, unpaired, tell } = await used();
    tell({ type: 'joined', peer: stranger, invite: frames.at(-1)?.invite });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told).toEqual([`failed ${stranger}`]);
    expect(unpaired()).toEqual([stranger]);
  });

  it('gets a new try with each code, and each one that fails is reported', async () => {
    const { identity, onCodeUsed, told, frames, withheld, useCode, tell } = await used();
    withheld.add('send');
    tell(await guessFor(identity.deviceId));
    await vi.waitFor(() => expect(sends(frames)).toHaveLength(1));
    await useCode();
    await vi.waitFor(() => expect(onCodeUsed).toHaveBeenCalledTimes(2));
    expect(told).toEqual([`failed ${stranger}`]);
    // Something late about the first code says nothing about the second.
    tell({ type: 'error', id: sends(frames)[0]?.id, code: 'offline' });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(told).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toEqual([`failed ${stranger}`, `failed ${stranger}`]);
  });

  it('isn’t reported when the app ended it itself', async () => {
    const { link, told } = await used();
    await link.unpair(stranger);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told).toEqual([]);
  });

  it('is told apart from one that used a code which was replaced', async () => {
    let tell = (_frame: object) => {};
    const frames = relayThat((frame, reply) => {
      tell = reply;
      tell({ type: 'ok', id: frame.id });
    });
    const { identity, link, onCodeUsed, told } = await connect();
    await link.createTypedCode();
    const old = frames.at(-1)?.invite;
    await link.createTypedCode();
    tell({ type: 'joined', peer: stranger, invite: old });
    tell(await guessFor(identity.deviceId));
    await settle();
    expect(sends(frames)).toEqual([]);
    expect(onCodeUsed).not.toHaveBeenCalled();
    expect(told).toEqual([]);
    expect(frames.at(-1)).toMatchObject({ type: 'unpair', peer: stranger });
  });
});

describe('a device that uses a code which has ended', () => {
  /** A device on a relay that says strangers have used a code it doesn't know. */
  async function withEndedCode() {
    let tell = (_frame: object) => {};
    const frames = relayThat((_frame, reply) => {
      tell = reply;
    });
    const device = await connect();
    device.link.createPairingCode().catch(() => undefined);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    const join = (peer: string) => tell({ type: 'joined', peer, invite: stranger });
    return { ...device, frames, join };
  }

  it('stays paired if it was, until it gives up itself', async () => {
    const { link, secrets, told, frames, join } = await withEndedCode();
    secrets.set(stranger, new Uint8Array(32));
    join(stranger);
    await settle();
    expect([frames.length, secrets.size, told]).toEqual([1, 1, []]);
    link.close();
  });

  it('is unpaired once, however often the relay says it', async () => {
    const { link, frames, join } = await withEndedCode();
    for (let count = 0; count < 50; count++) join(stranger);
    await settle();
    expect(frames.slice(1)).toMatchObject([{ type: 'unpair', peer: stranger }]);
    link.close();
  });

  it('ends the connection when there are more than an honest relay could let in', async () => {
    const { told, frames, join } = await withEndedCode();
    for (let count = 0; count < 50; count++) {
      join(toBase64Url(crypto.getRandomValues(new Uint8Array(32))));
    }
    expect(told).toEqual(['closed']);
    await settle();
    expect(frames.length).toBeLessThan(10);
  });
});

describe('a device that scanned the code', () => {
  /** A device showing a QR code, and another one that used it and starts handshakes by hand. */
  async function scanned() {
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

  it('is paired once the last message is in, and stays so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { useCode, handshake, say, secrets, told, frames, peer, tell } = await scanned();
    say(await handshake(await useCode()));
    await vi.waitFor(() => expect(told).toEqual([`paired ${peer}`]));
    await vi.advanceTimersByTimeAsync(60_000);
    expect([...secrets.keys()]).toEqual([peer]);
    expect(frames.filter(({ type }) => type === 'unpair')).toEqual([]);
    tell({ type: 'unpaired', peer });
    await vi.waitFor(() => expect(told).toHaveLength(2));
    expect(told).toEqual([`paired ${peer}`, `unpaired ${peer}`]);
  });

  it("isn't paired when the code expired before the last message, even if the clock goes back", async () => {
    const { useCode, handshake, say, hello, secrets, told, frames } = await scanned();
    const secret = await useCode();
    const finish = await handshake(secret);
    const now = Date.now();
    // Only the clock moves, as if the timer that gives up had not run yet.
    vi.useFakeTimers({ now: now + 5 * 60_000, toFake: ['Date'] });
    say(finish);
    await settle();
    expect([secrets.size, told]).toEqual([0, []]);
    vi.setSystemTime(now);
    await hello(secret);
    await settle();
    expect(sends(frames)).toHaveLength(1);
  });

  it("isn't paired with a code that another one followed", async () => {
    const { useCode, handshake, say, secrets, told, peer } = await scanned();
    const finish = await handshake(await useCode());
    await useCode();
    say(finish);
    await settle();
    expect([secrets.size, told]).toEqual([0, [`failed ${peer}`]]);
  });

  it('leaves nothing behind when the connection ends while its pairing is saved', async () => {
    const { link, useCode, handshake, say, secrets, hooks, told, peer } = await scanned();
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    hooks.beforeSaving = () => {
      saving.resolve();
      return saved.promise;
    };
    say(await handshake(await useCode()));
    await saving.promise;
    link.close();
    saved.resolve();
    await settle();
    expect(told).toEqual([`failed ${peer}`, 'closed']);
    expect(secrets.size).toBe(0);
  });

  it("isn't paired any more when it uses another code before the relay confirms", async () => {
    const { useCode, handshake, say, secrets, told, frames, withheld, peer, tell } =
      await scanned();
    withheld.add('confirm');
    say(await handshake(await useCode()));
    await vi.waitFor(() => expect(frames.at(-1)?.type).toBe('confirm'));
    const { id } = frames.at(-1) ?? {};
    await useCode();
    tell({ type: 'ok', id });
    await settle();
    expect([secrets.size, told]).toEqual([0, [`failed ${peer}`]]);
  });

  it('is reported in time, even if the relay never confirms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { useCode, handshake, say, told, frames, withheld, peer } = await scanned();
    withheld.add('confirm');
    const finish = await handshake(await useCode());
    await vi.advanceTimersByTimeAsync(14_000);
    say(finish);
    await vi.waitFor(() => expect(frames.at(-1)?.type).toBe('confirm'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toEqual([`failed ${peer}`]);
  });

  it("can't pair any more after the time for it is over", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { useCode, hello, told, frames, peer } = await scanned();
    const secret = await useCode();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(told).toEqual([`failed ${peer}`]);
    vi.useRealTimers();
    await hello(secret);
    await settle();
    expect(sends(frames)).toEqual([]);
  });
});
