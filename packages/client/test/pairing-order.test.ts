import { INVITE_TTL_MS, toBase64Url } from '@tippi/relay-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdentity } from '../src/index.js';
import { formatPairingCode, newPairingSecret } from '../src/pairing-code.js';
import { scanned } from './hand-made-guest.js';
import { connect, type Frame, relayThat, sends, settle, stranger } from './pretend-relay.js';

const randomId = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
/** What the app's own code threw, which the library must pass on without stumbling over it. */
let thrown: unknown[];

beforeEach(() => {
  thrown = [];
  const real = queueMicrotask;
  vi.stubGlobal('queueMicrotask', (work: () => void) =>
    real(() => {
      try {
        work();
      } catch (error) {
        thrown.push(error);
      }
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the device showing the codes', () => {
  it('keeps a new pairing when the relay said meanwhile that an ended code was used', async () => {
    const { useCode, handshake, say, hooks, frames, withheld, peer, tell, secrets, told } =
      await scanned();
    withheld.add('confirm');
    say(await handshake(await useCode()));
    await vi.waitFor(() => expect(frames.at(-1)?.type).toBe('confirm'));
    const read = Promise.withResolvers<void>();
    hooks.afterReading = () => read.promise;
    tell({ type: 'joined', peer, invite: stranger });
    tell({ type: 'ok', id: frames.at(-1)?.id });
    await vi.waitFor(() => expect(told).toEqual([`paired ${peer}`]));
    read.resolve();
    await settle();
    expect(secrets.size).toBe(1);
    expect(frames.filter(({ type }) => type === 'unpair')).toEqual([]);
  });

  it('ends a failed pairing although the app fails when it is told', async () => {
    const { useCode, handshake, say, hooks, peer, tell, secrets, told } = await scanned();
    const finish = await handshake(await useCode());
    hooks.onTold = () => {
      throw new Error('broken app');
    };
    tell({ type: 'unpaired', peer });
    say(finish);
    await settle();
    expect(told).toEqual([`failed ${peer}`, `unpaired ${peer}`]);
    expect(secrets.size).toBe(0);
    expect(thrown).toHaveLength(2);
  });

  it('finishes a pairing although the app fails when it is told', async () => {
    const { useCode, handshake, say, hooks, frames, peer, secrets, told } = await scanned();
    hooks.onTold = () => {
      throw new Error('broken app');
    };
    say(await handshake(await useCode()));
    await vi.waitFor(() => expect(sends(frames)).toHaveLength(2));
    expect([told, secrets.size, thrown.length]).toEqual([[`paired ${peer}`], 1, 1]);
  });

  it('tells the app everything when the connection ends, although it fails each time', async () => {
    const { link, useCode, frames, hooks, peer, tell, told } = await scanned();
    await useCode();
    await link.createPairingCode();
    tell({ type: 'joined', peer: stranger, invite: frames.at(-1)?.invite });
    hooks.onTold = () => {
      throw new Error('broken app');
    };
    link.close();
    expect(told).toEqual([`failed ${peer}`, `failed ${stranger}`, 'closed']);
  });

  it('ends the pairing before, too, when the connection ends', async () => {
    const { link, useCode, peer, secrets } = await scanned();
    secrets.set(peer, new Uint8Array(32));
    await useCode();
    link.close();
    await settle();
    expect(secrets.size).toBe(0);
  });

  it('ends a code that was used before the app unpaired the device', async () => {
    const { link, useCode, hello, hooks, peer, told, frames, tell } = await scanned();
    await useCode();
    hooks.onTold = () => void link.unpair(peer);
    const next = await useCode();
    const invite = frames.findLast(({ type }) => type === 'invite')?.invite;
    hooks.onTold = () => {};
    await settle();
    await hello(next);
    await settle();
    expect(told).toEqual([`failed ${peer}`]);
    expect(sends(frames)).toEqual([]);
    tell({ type: 'joined', peer: stranger, invite });
    await settle();
    expect(frames.at(-1)).toMatchObject({ type: 'unpair', peer: stranger });
  });

  it('says at once that the next code was used, even if the relay never confirms', async () => {
    const { useCode, handshake, say, onCodeUsed, frames, withheld } = await scanned();
    withheld.add('confirm');
    say(await handshake(await useCode()));
    await vi.waitFor(() => expect(frames.at(-1)?.type).toBe('confirm'));
    await useCode();
    await settle();
    expect(onCodeUsed).toHaveBeenCalledTimes(2);
  });

  it('shows a code to scan and one to type at the same time', async () => {
    const { link, frames, tell, onCodeUsed } = await scanned();
    await link.createPairingCode();
    const { invite } = frames[0] as Frame;
    await link.createTypedCode();
    tell({ type: 'joined', peer: stranger, invite });
    expect(onCodeUsed).toHaveBeenCalledTimes(1);
  });

  it('knows nothing of a code the relay refused', async () => {
    const { link, frames, tell, onCodeUsed, withheld } = await scanned();
    withheld.add('invite');
    const refused = expect(link.createPairingCode()).rejects.toMatchObject({ code: 'offline' });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    const { id, invite } = frames[0] as Frame;
    tell({ type: 'error', id, code: 'offline' });
    await refused;
    tell({ type: 'joined', peer: stranger, invite });
    expect(onCodeUsed).not.toHaveBeenCalled();
  });

  it('never opens an expired code again, even if the clock goes back', async () => {
    const { link, frames, tell, onCodeUsed } = await scanned();
    await link.createPairingCode();
    const invite = frames.at(-1)?.invite;
    const now = Date.now();
    vi.useFakeTimers({ now: now + INVITE_TTL_MS, toFake: ['Date'] });
    await link.createPairingCode();
    vi.setSystemTime(now);
    tell({ type: 'joined', peer: stranger, invite });
    expect(onCodeUsed).not.toHaveBeenCalled();
  });

  it('ends the connection when the relay makes it forget too many devices', async () => {
    const { link, tell, hooks, told } = await scanned();
    await link.createPairingCode();
    hooks.beforeDeleting = () => new Promise(() => {});
    for (let count = 0; count < 600; count++) tell({ type: 'unpaired', peer: randomId() });
    expect(told).toEqual(['closed']);
  });
});

describe('the device that uses a code', () => {
  /** A device on a relay that lets it in, and a way to make codes of another device. */
  async function using(refuse: Partial<Record<string, string>> = {}) {
    let tell = (_frame: object) => {};
    const withheld = new Set<string>();
    const answer = (frame: Frame) => {
      const code = refuse[frame.type];
      if (code) tell({ type: 'error', id: frame.id, code });
      else if (frame.type === 'find') tell({ type: 'found', id: frame.id, host });
      else tell({ type: 'ok', id: frame.id });
    };
    const frames = relayThat((frame, reply) => {
      tell = reply;
      if (!withheld.has(frame.type)) answer(frame);
    });
    const device = await connect();
    const host = (await createIdentity()).deviceId;
    const newCode = () =>
      formatPairingCode({ relayUrl: 'wss://relay.example.com', host, secret: newPairingSecret() });
    const failure = (text: string) => device.link.pair(text).then(() => 'paired', codeOf);
    const count = (kind: string) => frames.filter(({ type }) => type === kind).length;
    return {
      ...device,
      frames,
      withheld,
      host,
      newCode,
      failure,
      count,
      answer,
      tell: (frame: object) => tell(frame),
    };
  }
  const codeOf = (error: { code?: string }) => error.code;

  it('says so when a failed pairing also ends the one before', async () => {
    const { link, host, secrets, told, failure, count, newCode } = await using();
    secrets.set(host, new Uint8Array(32));
    const failed = failure(newCode());
    await vi.waitFor(() => expect(count('send')).toBe(1));
    link.close();
    expect(await failed).toBe('closed');
    expect(secrets.size).toBe(0);
    expect(told.filter((what) => what !== 'closed')).toEqual([`unpaired ${host}`]);
  });

  it('says nothing about a pairing before when there was none', async () => {
    const { link, told, failure, count, newCode } = await using();
    const failed = failure(newCode());
    await vi.waitFor(() => expect(count('send')).toBe(1));
    link.close();
    await failed;
    expect(told).toEqual(['closed']);
  });

  it.each(['scanned', 'typed'])('says it once when the other device ends it: %s', async (kind) => {
    const { host, secrets, told, failure, count, newCode, tell } = await using();
    secrets.set(host, new Uint8Array(32));
    const failed = failure(kind === 'typed' ? '0NCE00-T01D' : newCode());
    await vi.waitFor(() => expect(count('send')).toBe(1));
    tell({ type: 'unpaired', peer: host });
    expect(await failed).toBe('not_paired');
    await settle();
    expect(told).toEqual([`unpaired ${host}`]);
    expect(count('unpair')).toBe(0);
  });

  it('stays paired when the relay refuses the new code', async () => {
    const { host, secrets, told, failure, count, newCode } = await using({
      join: 'invite_invalid',
    });
    secrets.set(host, new Uint8Array(32));
    expect(await failure(newCode())).toBe('invite_invalid');
    expect([secrets.size, told, count('unpair')]).toEqual([1, [], 0]);
  });

  it('ends the pairing when the relay may have let it in but never said so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const { host, secrets, told, failure, count, newCode, withheld } = await using();
    secrets.set(host, new Uint8Array(32));
    withheld.add('join');
    const failed = failure(newCode());
    await vi.waitFor(() => expect(count('join')).toBe(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await failed).toBe('timeout');
    expect([secrets.size, told, count('unpair')]).toEqual([0, [`unpaired ${host}`], 1]);
  });

  it('goes no further once the app has unpaired the other one', async () => {
    const { link, host, failure, frames, count, newCode, withheld, answer } = await using();
    withheld.add('join');
    const failed = failure(newCode());
    await vi.waitFor(() => expect(count('join')).toBe(1));
    await link.unpair(host);
    const join = frames.find(({ type }) => type === 'join');
    if (join) answer(join);
    expect(await failed).toBe('not_paired');
    await settle();
    expect(count('send')).toBe(0);
  });

  it('goes on with a new code when an earlier one is still under way', async () => {
    const { link, failure, count, newCode } = await using();
    const first = failure(newCode());
    await vi.waitFor(() => expect(count('send')).toBe(1));
    const second = failure(newCode());
    expect(await first).toBe('not_paired');
    await vi.waitFor(() => expect(count('send')).toBe(2));
    await settle();
    expect(count('unpair')).toBe(0);
    link.close();
    expect(await second).toBe('closed');
  });

  it('isn’t stopped by late news about the pairing before', async () => {
    const { link, host, failure, frames, count, newCode, withheld, answer, tell, secrets, told } =
      await using();
    secrets.set(host, new Uint8Array(32));
    withheld.add('join');
    const pairing = failure(newCode());
    await vi.waitFor(() => expect(count('join')).toBe(1));
    tell({ type: 'unpaired', peer: host });
    const join = frames.find(({ type }) => type === 'join');
    if (join) answer(join);
    await vi.waitFor(() => expect(count('send')).toBe(1));
    link.close();
    expect(await pairing).toBe('closed');
    expect(told).toEqual([`unpaired ${host}`, 'closed']);
  });
});
