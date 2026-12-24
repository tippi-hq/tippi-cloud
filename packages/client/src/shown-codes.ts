import { INVITE_TTL_MS } from '@tippi/relay-protocol';
import { LinkError } from './errors.js';
import { formatPairingCode, inviteIdFor, newPairingSecret } from './pairing-code.js';
import { formatTypedCode, inviteIdForName, newTypedCode, type TypedCode } from './typed-code.js';

/** Names are short, so two devices can pick the same one. This many times in a row is no accident. */
const MAX_NAME_TRIES = 5;

export interface ScannedCode {
  readonly invite: string;
  readonly secret: Uint8Array<ArrayBuffer>;
  readonly expiresAt: number;
}

export interface OpenTypedCode {
  readonly invite: string;
  readonly code: TypedCode;
  readonly expiresAt: number;
}

export interface ShownCodesOptions {
  readonly deviceId: string;
  readonly relayUrl: string;
  request(request: { type: 'invite' | 'publish'; invite: string }): Promise<void>;
}

/** The codes this device is showing. Each can be used once, and only until it expires. */
export class ShownCodes {
  readonly #open = new Map<string, ScannedCode | OpenTypedCode>();
  #withdrawals = 0;

  constructor(private readonly options: ShownCodesOptions) {}

  async newScanned(): Promise<string> {
    const checkWanted = this.#untilWithdrawn();
    const secret = newPairingSecret();
    const invite = await inviteIdFor(secret);
    checkWanted();
    this.#dropExpired();
    this.#open.set(invite, { invite, secret, expiresAt: Date.now() + INVITE_TTL_MS });
    try {
      await this.options.request({ type: 'invite', invite });
      checkWanted();
    } catch (error) {
      this.#open.delete(invite);
      throw error;
    }
    const { deviceId, relayUrl } = this.options;
    return formatPairingCode({ relayUrl, host: deviceId, secret });
  }

  /** Ends the typed code before it, so there is only one to guess at. */
  async newTyped(): Promise<string> {
    const checkWanted = this.#untilWithdrawn();
    for (let tries = 1; ; tries++) {
      const code = newTypedCode();
      const invite = await inviteIdForName(code.name);
      try {
        checkWanted();
        await this.options.request({ type: 'publish', invite });
        checkWanted();
        for (const [id, open] of this.#open) if ('code' in open) this.#open.delete(id);
        // Not before the relay agrees, or it could guess at codes that nobody will ever see.
        this.#open.set(invite, { invite, code, expiresAt: Date.now() + INVITE_TTL_MS });
        return formatTypedCode(code);
      } catch (error) {
        const taken = error instanceof LinkError && error.code === 'invite_taken';
        if (!taken || tries === MAX_NAME_TRIES) throw error;
      }
    }
  }

  /** Ends them all. One that is still being made fails with `code_withdrawn`. */
  withdraw(): void {
    this.#withdrawals++;
    this.#open.clear();
  }

  has(invite: string): boolean {
    return this.#open.has(invite);
  }

  /** Uses a code up, and returns it if it was showing. */
  take(invite: string): ScannedCode | OpenTypedCode | undefined {
    const open = this.#open.get(invite);
    this.#open.delete(invite);
    return open;
  }

  /** Not only passed over, or they would work again if the clock were set back. */
  #dropExpired(): void {
    for (const [invite, { expiresAt }] of this.#open) {
      if (expiresAt <= Date.now()) this.#open.delete(invite);
    }
  }

  /** Throws once the codes asked for before now have been withdrawn. */
  #untilWithdrawn(): () => void {
    const before = this.#withdrawals;
    return () => {
      if (this.#withdrawals !== before) throw new LinkError('code_withdrawn');
    };
  }
}
