import { fromBase64Url, INVITE_TTL_MS, MAX_PEERS, toBase64Url } from '@tippi/relay-protocol';
import { LinkError } from './errors.js';
import { Purpose } from './handshake.js';
import type { Identity } from './identity.js';
import {
  formatPairingCode,
  inviteIdFor,
  newPairingSecret,
  parsePairingCode,
} from './pairing-code.js';
import { PeerLink } from './peer-link.js';
import { RelayConnection, type RelayEvent } from './relay-connection.js';
import {
  formatTypedCode,
  inviteIdForName,
  newTypedCode,
  parseTypedCode,
  type TypedCode,
} from './typed-code.js';
import { TypedPairing } from './typed-pairing.js';

/** Names are short, so two devices can pick the same one. This many times in a row is no accident. */
const MAX_NAME_TRIES = 5;

/**
 * Typed codes that led to a device. They are used up, so a relay that finds one again is lying to get
 * another guess. Kept outside the connection, because the relay can end that whenever it likes.
 */
const triedCodes = new Set<string>();

/** Where the app keeps the secret it shares with each paired device. Use secure storage. */
export interface PeerStore {
  get(peer: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  set(peer: string, secret: Uint8Array<ArrayBuffer>): Promise<void>;
  delete(peer: string): Promise<void>;
}

export interface DeviceLinkOptions {
  readonly identity: Identity;
  readonly relayUrl: string;
  readonly peers: PeerStore;
  /**
   * Handles a message. The sender is told it arrived once this resolves. The same message can come
   * twice if the sender never heard back, so the app should be able to recognise repeats.
   */
  onMessage(peer: string, message: Uint8Array<ArrayBuffer>): Promise<void>;
  /**
   * Someone has used the code on screen, so take it down. If `onPaired` doesn't follow, it may have been
   * a guess: tell the user, and make a new code only when they ask for one.
   */
  onCodeUsed?(peer: string): void;
  onPaired?(peer: string): void;
  onUnpaired?(peer: string): void;
  onClosed?(): void;
}

interface OpenSecret {
  readonly secret: Uint8Array<ArrayBuffer>;
  readonly expiresAt: number;
}

/** One device's connection to all the devices it is paired with. */
export class DeviceLink {
  #relay: RelayConnection | undefined;
  readonly #links = new Map<string, PeerLink>();
  /** Codes this device is showing, by invite ID. */
  readonly #invites = new Map<string, OpenSecret>();
  /** Devices that are pairing right now. */
  readonly #pairing = new Map<string, OpenSecret>();
  readonly #typed: TypedPairing;

  private constructor(private readonly options: DeviceLinkOptions) {
    this.#typed = new TypedPairing({
      deviceId: options.identity.deviceId,
      transmit: (peer, bytes) => this.#transmit(peer, bytes),
      onSecret: (peer, secret) => this.#allowPairing(peer, secret),
    });
  }

  /** Connects to the relay and signs in. */
  static async connect(options: DeviceLinkOptions): Promise<DeviceLink> {
    const link = new DeviceLink(options);
    link.#relay = await RelayConnection.open(options.relayUrl, options.identity, {
      onEvent: (event) => link.#onEvent(event),
      onClosed: () => link.#onClosed(),
    });
    return link;
  }

  /**
   * Makes a pairing code to show as a QR code. It works once, for five minutes, and only while this
   * connection lasts.
   */
  async createPairingCode(): Promise<string> {
    const secret = newPairingSecret();
    const invite = await inviteIdFor(secret);
    this.#invites.set(invite, { secret, expiresAt: Date.now() + INVITE_TTL_MS });
    try {
      await this.#connection().request({ type: 'invite', invite });
    } catch (error) {
      this.#invites.delete(invite);
      throw error;
    }
    const { identity, relayUrl } = this.options;
    return formatPairingCode({ relayUrl, host: identity.deviceId, secret });
  }

  /**
   * Makes a code short enough to type, for when the other device can't scan. It lasts as long as a QR
   * code does, and whoever uses it gets one try.
   */
  async createTypedCode(): Promise<string> {
    for (let tries = 1; ; tries++) {
      const code = newTypedCode();
      const invite = await inviteIdForName(code.name);
      try {
        await this.#connection().request({ type: 'publish', invite });
        // Not before the relay agrees, or it could guess at codes that nobody will ever see.
        this.#typed.show(invite, code);
        return formatTypedCode(code);
      } catch (error) {
        const taken = error instanceof LinkError && error.code === 'invite_taken';
        if (!taken || tries === MAX_NAME_TRIES) throw error;
      }
    }
  }

  /**
   * Ends the codes nobody has used yet, for when one is taken off the screen. The relay still counts
   * them as open until they expire, but using one leads nowhere.
   */
  withdrawCodes(): void {
    this.#invites.clear();
    this.#typed.withdraw();
  }

  /**
   * Ends every code, and every pairing they started that hasn't finished. Call it when the user cancels
   * or the app gives up waiting: a used code would otherwise let its device in until it expires.
   */
  async cancelPairing(): Promise<void> {
    this.withdrawCodes();
    const peers = new Set([...this.#pairing.keys(), ...this.#typed.pairing()]);
    await Promise.all([...peers].map((peer) => this.unpair(peer)));
  }

  /**
   * Pairs with the device showing this code, scanned or typed. Returns that device's ID. If pairing
   * starts and then fails, neither device stays paired, even if they were before.
   */
  async pair(text: string): Promise<string> {
    const typed = parseTypedCode(text);
    const host = typed ? await this.#findTyped(typed) : await this.#joinScanned(text);
    try {
      if (typed) this.#allowPairing(host, await this.#typed.agree(host, typed));
      await this.#link(host).connect(Purpose.pairing);
    } catch (error) {
      // The other device may think it worked. Ending it on both sides never leaves half a pairing.
      await this.unpair(host).catch(() => {
        // The relay is out of reach. This device has still forgotten the other one.
      });
      throw error;
    }
    return host;
  }

  async #findTyped(code: TypedCode): Promise<string> {
    const attempt = `${this.options.identity.deviceId} ${formatTypedCode(code)}`;
    if (triedCodes.has(attempt)) throw new LinkError('invite_invalid');
    const host = await this.#connection().find(await inviteIdForName(code.name));
    triedCodes.add(attempt);
    return host;
  }

  async #joinScanned(text: string): Promise<string> {
    const code = parsePairingCode(text);
    if (!code) throw new LinkError('pairing_code_invalid');
    if (new URL(code.relayUrl).host !== new URL(this.options.relayUrl).host) {
      throw new LinkError('different_relay');
    }
    const { host, secret } = code;
    const invite = await inviteIdFor(secret);
    await this.#connection().request({ type: 'join', host, invite });
    this.#allowPairing(host, secret);
    return host;
  }

  #allowPairing(peer: string, secret: Uint8Array<ArrayBuffer>): void {
    this.#pairing.set(peer, { secret, expiresAt: Date.now() + INVITE_TTL_MS });
  }

  /** Sends an encrypted message. Resolves once the other device has handled it. */
  send(peer: string, message: Uint8Array): Promise<void> {
    return this.#link(peer).send(message);
  }

  /** Ends a pairing, on both devices. */
  async unpair(peer: string): Promise<void> {
    // Forgotten here first, so the pairing is over even if the relay can't be reached.
    await this.#forget(peer);
    await this.#connection().request({ type: 'unpair', peer });
  }

  close(): void {
    this.#relay?.close();
  }

  #onEvent(event: RelayEvent): void {
    switch (event.type) {
      case 'joined': {
        const opened = this.#invites.get(event.invite);
        this.#invites.delete(event.invite);
        if (opened) this.#pairing.set(event.peer, opened);
        if (opened || this.#typed.joined(event.peer, event.invite)) {
          this.options.onCodeUsed?.(event.peer);
        }
        return;
      }
      case 'message': {
        const bytes = fromBase64Url(event.payload);
        if (this.#typed.receive(event.from, bytes)) return;
        // An honest relay only passes on messages from paired devices, and there is a limit to those.
        if (!this.#links.has(event.from) && this.#links.size >= 2 * MAX_PEERS) {
          this.close();
          return;
        }
        this.#link(event.from).receive(bytes);
        return;
      }
      case 'unpaired':
        this.#forget(event.peer).then(
          () => this.options.onUnpaired?.(event.peer),
          // The relay has already dropped the pairing, so the leftover secret opens nothing.
          () => this.options.onUnpaired?.(event.peer),
        );
        return;
    }
  }

  #link(peer: string): PeerLink {
    const existing = this.#links.get(peer);
    if (existing) return existing;
    const link: PeerLink = new PeerLink({
      identity: this.options.identity,
      peer,
      transmit: (bytes) => this.#transmit(peer, bytes),
      sharedSecret: (purpose) => this.#sharedSecret(peer, purpose),
      onPairing: (secret) => this.#finishPairing(peer, link, secret),
      onMessage: (message) => this.options.onMessage(peer, message),
    });
    this.#links.set(peer, link);
    return link;
  }

  #transmit(peer: string, bytes: Uint8Array): Promise<void> {
    return this.#connection().request({ type: 'send', to: peer, payload: toBase64Url(bytes) });
  }

  async #sharedSecret(peer: string, purpose: Purpose) {
    if (purpose === Purpose.session) return this.options.peers.get(peer);
    const pairing = this.#pairing.get(peer);
    return pairing && pairing.expiresAt > Date.now() ? pairing.secret : undefined;
  }

  async #finishPairing(
    peer: string,
    link: PeerLink,
    secret: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const pairing = this.#pairing.get(peer);
    try {
      await this.#connection().request({ type: 'confirm', peer });
      await this.options.peers.set(peer, secret);
    } finally {
      // Not before, so that `cancelPairing` still finds a pairing that is being saved.
      if (this.#pairing.get(peer) === pairing) this.#pairing.delete(peer);
    }
    // Unpaired in the meantime: `#forget` is waiting for this, and deletes the secret next.
    if (this.#links.get(peer) !== link) throw new LinkError('not_paired');
    this.options.onPaired?.(peer);
  }

  async #forget(peer: string): Promise<void> {
    const link = this.#links.get(peer);
    this.#links.delete(peer);
    this.#pairing.delete(peer);
    this.#typed.forget(peer);
    await link?.dispose(new LinkError('not_paired'));
    await this.options.peers.delete(peer);
  }

  #onClosed(): void {
    for (const link of this.#links.values()) void link.dispose(new LinkError('closed'));
    this.#links.clear();
    this.#typed.close();
    this.options.onClosed?.();
  }

  #connection(): RelayConnection {
    if (!this.#relay) throw new LinkError('closed');
    return this.#relay;
  }
}
