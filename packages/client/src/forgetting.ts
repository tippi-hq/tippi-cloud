import type { RelayEvent } from './relay-connection.js';

/**
 * Devices that are being forgotten. Until that is done, one could still find its old secret, so what
 * the relay says about it is held back, and kept in order because it may be pairing anew.
 */
export class Forgetting {
  readonly #running = new Map<string, { done: Promise<void>; held: RelayEvent[] }>();

  constructor(private readonly passOn: (event: RelayEvent) => void) {}

  has(peer: string): boolean {
    return this.#running.has(peer);
  }

  /** Holds an event back if its device is being forgotten. Returns how many it holds for that device. */
  hold(event: RelayEvent): number {
    const running = this.#running.get(event.type === 'message' ? event.from : event.peer);
    return running?.held.push(event) ?? 0;
  }

  /** Forgets a device, unless that is already happening. `onDone` runs before what was held back. */
  start(peer: string, forget: () => Promise<void>, onDone?: () => void): Promise<void> {
    const running = this.#running.get(peer);
    if (running) return running.done;
    const done = forget();
    const held: RelayEvent[] = [];
    this.#running.set(peer, { done, held });
    const carryOn = () => {
      this.#running.delete(peer);
      // Each by itself, so that an error in the app's own code doesn't stop the rest.
      if (onDone) queueMicrotask(onDone);
      for (const event of held) queueMicrotask(() => this.passOn(event));
    };
    done.then(carryOn, carryOn);
    return done;
  }

  /** The work still going on. */
  all(): Promise<void>[] {
    return [...this.#running.values()].map(({ done }) => done);
  }
}
