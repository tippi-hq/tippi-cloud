import { toBase64Url } from '@tippi/relay-protocol';
import { vi } from 'vitest';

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
