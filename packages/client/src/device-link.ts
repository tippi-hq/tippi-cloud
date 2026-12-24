import {
  fromBase64Url,
  INVITE_TTL_MS,
  MAX_OPEN_INVITES,
  MAX_PEERS,
  toBase64Url,
} from '@tippi/relay-protocol';
import { LinkError } from './errors.js';
import { Forgetting } from './forgetting.js';
import { Purpose } from './handshake.js';
import type { Identity } from './identity.js';
import {
  formatPairingCode,
  inviteIdFor,
  newPairingSecret,
  parsePairingCode,
} from './pairing-code.js';
import { PairingTries } from './pairing-tries.js';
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

/** Far more than an honest relay passes on in the moment it takes to forget a device. */
const MAX_HELD_EVENTS = 200;

/**
 * Typed codes that led to a device, or are being looked up. The first are used up, so a relay that finds
 * one again is lying to get another guess. Kept outside the connection, because the relay can end that
 * whenever it likes.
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
   * Someone has used the code on screen, so take it down. Either `onPaired` or `onPairingFailed`
   * follows, unless the app unpairs that device or cancels first.
   */
  onCodeUsed?(peer: string): void;
  /**
   * A device used a code and can't pair with it any more. If it was paired before, that has ended too.
   * It may have been a guess: tell the user, and make a new code only when they ask for one.
   */
  onPairingFailed?(peer: string): void;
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
  /** Pairings being saved, which goes on if the connection ends. */
  readonly #saving = new Map<string, Promise<void>>();
  readonly #forgetting = new Forgetting((event) => {
    // After the connection has ended, none of it matters any more.
    if (!this.#closed) this.#onEvent(event);
  });
  #withdrawals = 0;
  #closed = false;
  readonly #tries = new PairingTries((peer, invite) => this.#giveUp(peer, invite));
  /** Devices being unpaired because the code they used had ended. */
  readonly #refusing = new Set<string>();
  readonly #typed: TypedPairing;

  private constructor(private readonly options: DeviceLinkOptions) {
    this.#typed = new TypedPairing({
      deviceId: options.identity.deviceId,
      transmit: (peer, bytes) => this.#transmit(peer, bytes),
      isTrying: (peer, invite) => this.#tries.isRunning(peer, invite),
      onSecret: (peer, opened) => this.#pairing.set(peer, opened),
      onFailed: (peer, invite) => this.#giveUp(peer, invite),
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
    const checkWanted = this.#untilWithdrawn();
    const secret = newPairingSecret();
    const invite = await inviteIdFor(secret);
    checkWanted();
    this.#invites.set(invite, { secret, expiresAt: Date.now() + INVITE_TTL_MS });
    try {
      await this.#connection().request({ type: 'invite', invite });
      checkWanted();
    } catch (error) {
      this.#invites.delete(invite);
      throw error;
    }
    const { identity, relayUrl } = this.options;
    return formatPairingCode({ relayUrl, host: identity.deviceId, secret });
  }

  /**
   * Makes a code short enough to type, for when the other device can't scan. It lasts as long as a QR
   * code does, and whoever uses it gets one try. It ends the typed code before it.
   */
  async createTypedCode(): Promise<string> {
    const checkWanted = this.#untilWithdrawn();
    for (let tries = 1; ; tries++) {
      const code = newTypedCode();
      const invite = await inviteIdForName(code.name);
      try {
        checkWanted();
        await this.#connection().request({ type: 'publish', invite });
        checkWanted();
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
   * Ends the codes nobody has used yet, for when one is taken off the screen. One that is still being
   * made fails with `code_withdrawn`. The relay still counts them as open until they expire, but using
   * one leads nowhere.
   */
  withdrawCodes(): void {
    this.#withdrawals++;
    this.#invites.clear();
    this.#typed.withdraw();
  }

  /**
   * Ends every code this device made, and every pairing they started that hasn't finished. Call it when
   * the user cancels or the app gives up waiting: a used code would otherwise let its device in until it
   * expires. A device that was pairing again loses its old pairing too, as when pairing fails.
   *
   * If the relay can't be told, this fails, but only after the pairings have ended on this device.
   */
  async cancelPairing(): Promise<void> {
    this.withdrawCodes();
    const peers = new Set([...this.#tries.peers(), ...this.#saving.keys()]);
    const unpaired = [...peers].map((peer) => this.unpair(peer));
    // Also those that were already being forgotten.
    await allDone([...unpaired, ...this.#forgetting.all()]);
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
    // Noted before anything is awaited, so typing it twice at once is still one try.
    triedCodes.add(attempt);
    try {
      return await this.#connection().find(await inviteIdForName(code.name));
    } catch (error) {
      // It led to no device, so nobody has had a try at it.
      triedCodes.delete(attempt);
      throw error;
    }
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
  async send(peer: string, message: Uint8Array): Promise<void> {
    if (this.#forgetting.has(peer)) throw new LinkError('not_paired');
    return this.#link(peer).send(message);
  }

  /** Ends a pairing, on both devices. */
  async unpair(peer: string): Promise<void> {
    this.#tries.end(peer);
    // Forgotten here first, so the pairing is over even if the relay can't be reached. The relay is told
    // without waiting for that: told later, it would end a new pairing the peer has started since.
    const forgotten = this.#forget(peer);
    await allDone([forgotten, this.#connection().request({ type: 'unpair', peer })]);
  }

  close(): void {
    this.#relay?.close();
  }

  /** Throws once the codes asked for before now have been withdrawn. */
  #untilWithdrawn(): () => void {
    const before = this.#withdrawals;
    return () => {
      if (this.#withdrawals !== before) throw new LinkError('code_withdrawn');
    };
  }

  #onEvent(event: RelayEvent): void {
    const held = this.#forgetting.hold(event);
    if (held > MAX_HELD_EVENTS) this.close();
    if (held > 0) return;
    switch (event.type) {
      case 'joined':
        this.#onJoined(event);
        return;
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
        if (this.#tries.end(event.peer)) this.options.onPairingFailed?.(event.peer);
        this.#forget(event.peer, () => this.options.onUnpaired?.(event.peer)).catch(() => {
          // The relay has already dropped the pairing, so the leftover secret opens nothing.
        });
        return;
    }
  }

  /** The relay says this peer has used a code, and lets it send messages from now on. */
  #onJoined(event: Extract<RelayEvent, { type: 'joined' }>): void {
    const { peer, invite } = event;
    if (!this.#invites.has(invite) && !this.#typed.isShowing(invite)) {
      this.#refuse(peer);
      return;
    }
    if (this.#tries.end(peer)) {
      // Each code gives one try, so using the next one ends the try before.
      this.#forget(peer).catch(() => {
        // The next try has a secret of its own.
      });
      this.#forgetting.hold(event);
      this.options.onPairingFailed?.(peer);
      return;
    }
    const opened = this.#invites.get(invite);
    this.#invites.delete(invite);
    if (opened) this.#pairing.set(peer, opened);
    else this.#typed.joined(peer, invite);
    this.#tries.start(peer, invite);
    this.options.onCodeUsed?.(peer);
  }

  /** The code this peer used has ended here, so it has no reason to send anything. */
  #refuse(peer: string): void {
    if (this.#refusing.has(peer)) return;
    // The relay keeps no more codes open than this, so an honest one never gets there.
    if (this.#refusing.size >= MAX_OPEN_INVITES) {
      this.close();
      return;
    }
    this.#refusing.add(peer);
    const refuse = async () => {
      // A paired device may send already, and stays paired until it gives up itself.
      if (await this.options.peers.get(peer)) return;
      // It may be trying another code, which still counts.
      if (!this.#tries.isRunning(peer)) await this.unpair(peer);
    };
    refuse()
      .catch(() => {
        // It has no secret to pair with, and the relay stops letting it in after five minutes.
      })
      .finally(() => this.#refusing.delete(peer));
  }

  /** Ends a pairing that a used code started and that hasn't finished. */
  #giveUp(peer: string, invite: string): void {
    if (!this.#tries.isRunning(peer, invite)) return;
    this.unpair(peer).catch(() => {
      // The relay is gone, and the peer's way in with it.
    });
    this.options.onPairingFailed?.(peer);
  }

  #link(peer: string): PeerLink {
    const existing = this.#links.get(peer);
    if (existing) return existing;
    const link: PeerLink = new PeerLink({
      identity: this.options.identity,
      peer,
      transmit: (bytes) => this.#transmit(peer, bytes),
      sharedSecret: (purpose) => this.#sharedSecret(peer, purpose),
      onPairing: (secret, startedWith) => this.#finishPairing(peer, link, secret, startedWith),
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
    return this.#openPairing(peer)?.secret;
  }

  /** What this peer may pair with, until it expires. */
  #openPairing(peer: string): OpenSecret | undefined {
    const pairing = this.#pairing.get(peer);
    if (!pairing || pairing.expiresAt > Date.now()) return pairing;
    // Not only passed over, or it would work again if the clock were set back.
    this.#pairing.delete(peer);
    return undefined;
  }

  async #finishPairing(
    peer: string,
    link: PeerLink,
    secret: Uint8Array<ArrayBuffer>,
    startedWith: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    // Its code was cancelled or expired while the handshake was under way. The relay may say that the
    // peer has used another one since, but that proves nothing about this handshake.
    if (this.#openPairing(peer)?.secret !== startedWith) throw new LinkError('not_paired');
    this.#pairing.delete(peer);
    const saved = Promise.withResolvers<void>();
    this.#saving.set(peer, saved.promise);
    try {
      await this.#connection().request({ type: 'confirm', peer });
      await this.options.peers.set(peer, secret);
      if (this.#links.get(peer) !== link) {
        // Unpaired or disconnected in the meantime, so the other device never hears that it worked.
        await this.options.peers.delete(peer);
        throw new LinkError('not_paired');
      }
    } finally {
      this.#saving.delete(peer);
      saved.resolve();
    }
    this.#tries.end(peer);
    this.options.onPaired?.(peer);
  }

  /**
   * Ends everything with this peer. Once it resolves, nothing is left that could bring it back.
   * `onDone` runs before anything the relay said meanwhile is acted on.
   */
  #forget(peer: string, onDone?: () => void): Promise<void> {
    this.#pairing.delete(peer);
    this.#typed.forget(peer);
    const forget = async () => {
      const link = this.#links.get(peer);
      this.#links.delete(peer);
      await link?.dispose(new LinkError('not_paired'));
      await this.#saving.get(peer);
      await this.options.peers.delete(peer);
    };
    return this.#forgetting.start(peer, forget, onDone);
  }

  #onClosed(): void {
    this.#closed = true;
    for (const link of this.#links.values()) void link.dispose(new LinkError('closed'));
    this.#links.clear();
    this.#typed.close();
    for (const peer of this.#tries.peers()) {
      this.#tries.end(peer);
      this.options.onPairingFailed?.(peer);
    }
    this.options.onClosed?.();
  }

  #connection(): RelayConnection {
    if (!this.#relay) throw new LinkError('closed');
    return this.#relay;
  }
}

/** Waits for all of them, also when one fails, and then fails with the first error. */
async function allDone(work: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(work)).find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}
