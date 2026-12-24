/** How long a device that used a code has to finish pairing. */
const TRY_TIMEOUT_MS = 15_000;

/**
 * Devices that used one of this device's codes and haven't finished pairing. Each try belongs to one
 * code, so that something late about an earlier code can't end or help the next one.
 */
export class PairingTries {
  readonly #tries = new Map<string, { invite: string; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly onTimeout: (peer: string, invite: string) => void) {}

  start(peer: string, invite: string): void {
    this.end(peer);
    const timer = setTimeout(() => this.onTimeout(peer, invite), TRY_TIMEOUT_MS);
    this.#tries.set(peer, { invite, timer });
  }

  /** Whether this peer is still trying, with this code if one is given. */
  isRunning(peer: string, invite?: string): boolean {
    const running = this.#tries.get(peer);
    return !!running && (invite === undefined || running.invite === invite);
  }

  /** Returns whether this peer was still trying. */
  end(peer: string): boolean {
    clearTimeout(this.#tries.get(peer)?.timer);
    return this.#tries.delete(peer);
  }

  peers(): string[] {
    return [...this.#tries.keys()];
  }
}
