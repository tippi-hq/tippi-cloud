import { toBase64Url } from '@tippi/relay-protocol';
import { vi } from 'vitest';
import { startCode } from '../src/cpace.js';
import { encodeEnvelope, Kind } from '../src/envelope.js';
import { createIdentity, DeviceLink } from '../src/index.js';
import { newTypedCode } from '../src/typed-code.js';

export const stranger = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export type Frame = Record<string, unknown> & { type: string; id: number };

/** A relay that signs any device in, then answers each request however the test likes. */
export function relayThat(
  answer: (frame: Frame, tell: (frame: object) => void, end: () => void) => void,
) {
  const frames: Frame[] = [];
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  class FakeSocket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.#tell({ type: 'challenge', nonce }));
    }
    send(data: string): void {
      const frame: Frame = JSON.parse(data);
      if (frame.type === 'auth') {
        this.#tell({ type: 'ready' });
        return;
      }
      frames.push(frame);
      answer(
        frame,
        (reply) => this.#tell(reply),
        () => this.close(),
      );
    }
    close(): void {
      this.dispatchEvent(new Event('close'));
    }
    #tell(frame: object): void {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
    }
  }
  vi.stubGlobal('WebSocket', FakeSocket);
  return frames;
}

/** A device on that relay, and what its app was told and has saved. */
export async function connect() {
  const identity = await createIdentity();
  const onCodeUsed = vi.fn<(peer: string) => void>();
  const told: string[] = [];
  const secrets = new Map<string, Uint8Array<ArrayBuffer>>();
  /** Runs before a pairing is saved. */
  const hooks = { beforeSaving: async () => {} };
  const connectAgain = () =>
    DeviceLink.connect({
      identity,
      relayUrl: 'wss://relay.example.com',
      peers: {
        get: async (peer) => secrets.get(peer),
        set: async (peer, secret) => {
          await hooks.beforeSaving();
          secrets.set(peer, secret);
        },
        delete: async (peer) => void secrets.delete(peer),
      },
      onMessage: async () => {},
      onCodeUsed,
      onPaired: (peer) => void told.push(`paired ${peer}`),
      onPairingFailed: (peer) => void told.push(`failed ${peer}`),
      onUnpaired: (peer) => void told.push(`unpaired ${peer}`),
      onClosed: () => void told.push('closed'),
    });
  return { identity, onCodeUsed, told, secrets, hooks, connectAgain, link: await connectAgain() };
}

export const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
export const sends = (frames: Frame[]) => frames.filter(({ type }) => type === 'send');

/** A guess at a code, as a relay would send it after making up a device. */
export async function guessFor(showing: string) {
  const sessionId = crypto.getRandomValues(new Uint8Array(16));
  const { start } = await startCode({ code: newTypedCode(), typing: stranger, showing, sessionId });
  const payload = toBase64Url(encodeEnvelope({ kind: Kind.codeStart, sessionId, body: start }));
  return { type: 'message', from: stranger, payload };
}
