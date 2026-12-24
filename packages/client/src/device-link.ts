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
import { inviteIdFor, parsePairingCode } from './pairing-code.js';
import { PairingTries } from './pairing-tries.js';
import { PeerLink } from './peer-link.js';
import { RelayConnection, type RelayEvent } from './relay-connection.js';
import { ShownCodes } from './shown-codes.js';
import { tryOnce } from './tried-codes.js';
import { formatTypedCode, inviteIdForName, parseTypedCode } from './typed-code.js';
import { TypedPairing } from './typed-pairing.js';

/** Far more devices and events than an honest relay causes in the moment it takes to forget a device. */
const MAX_FORGETTING = 500;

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

interface Attempt {
  /** Whether the relay has let this device in. Until then, `unpaired` is about the pairing before. */
  hasJoined: boolean;
  wasPaired: boolean;
}

/** One device's connection to all the devices it is paired with. */
export class DeviceLink {
  #relay: RelayConnection | undefined;
  readonly #links = new Map<string, PeerLink>();
  readonly #codes: ShownCodes;
  /** Devices that are pairing right now. */
  readonly #pairing = new Map<string, OpenSecret>();
  /** Pairings being saved, which goes on if the connection ends. */
  readonly #saving = new Map<string, Promise<void>>();
  readonly #forgetting = new Forgetting((event) => {
    // After the connection has ended, none of it matters any more.
    if (!this.#closed) this.#onEvent(event);
  });
  #closed = false;
  readonly #tries = new PairingTries((peer, invite) => this.#giveUp(peer, invite));
  /** Devices being unpaired because the code they used had ended. Each ends when one pairs after all. */
  readonly #refusals = new Map<string, object>();
  /** Pairings this device started with another one's code, and whether the two were paired before. */
  readonly #attempts = new Map<string, Attempt>();
  readonly #typed: TypedPairing;

  private constructor(private readonly options: DeviceLinkOptions) {
    this.#codes = new ShownCodes({
      deviceId: options.identity.deviceId,
      relayUrl: options.relayUrl,
      request: (request) => this.#connection().request(request),
    });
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
  createPairingCode(): Promise<string> {
    return this.#codes.newScanned();
  }

  /**
   * Makes a code short enough to type, for when the other device can't scan. It lasts as long as a QR
   * code does, and whoever uses it gets one try. It ends the typed code before it.
   */
  createTypedCode(): Promise<string> {
    return this.#codes.newTyped();
  }

  /**
   * Ends the codes nobody has used yet, for when one is taken off the screen. One that is still being
   * made fails with `code_withdrawn`. The relay still counts them as open until they expire, but using
   * one leads nowhere.
   */
  withdrawCodes(): void {
    this.#codes.withdraw();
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
   * starts and then fails, neither device stays paired. If they were before, `onUnpaired` says so.
   */
  async pair(text: string): Promise<string> {
    const typed = parseTypedCode(text);
    if (typed) {
      const { deviceId } = this.options.identity;
      const host = await tryOnce(deviceId, formatTypedCode(typed), async () =>
        this.#connection().find(await inviteIdForName(typed.name)),
      );
      return this.#attempt(host, (attempt) => {
        attempt.hasJoined = true;
        return this.#typed.agree(host, typed);
      });
    }
    const code = parsePairingCode(text);
    if (!code) throw new LinkError('pairing_code_invalid');
    if (new URL(code.relayUrl).host !== new URL(this.options.relayUrl).host) {
      throw new LinkError('different_relay');
    }
    return this.#attempt(code.host, (attempt) => this.#join(code.host, code.secret, attempt));
  }

  async #join(
    host: string,
    secret: Uint8Array<ArrayBuffer>,
    attempt: Attempt,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const invite = await inviteIdFor(secret);
    try {
      await this.#connection().request({ type: 'join', host, invite });
    } catch (error) {
      const mayHaveJoined =
        error instanceof LinkError && (error.code === 'timeout' || error.code === 'closed');
      // The relay refused, so nothing has changed and there is nothing to end.
      if (!mayHaveJoined && this.#attempts.get(host) === attempt) this.#attempts.delete(host);
      throw error;
    }
    attempt.hasJoined = true;
    return secret;
  }

  /** Pairs with the secret both devices agree on. Unpairing the other device ends the attempt. */
  async #attempt(
    host: string,
    agree: (attempt: Attempt) => Promise<Uint8Array<ArrayBuffer>>,
  ): Promise<string> {
    const earlier = this.#attempts.get(host);
    const attempt = { hasJoined: false, wasPaired: earlier?.wasPaired ?? false };
    const isCurrent = () => this.#attempts.get(host) === attempt;
    // A newer code ends the attempt before, as it does on the device showing them.
    const ended = earlier && this.#forget(host);
    this.#attempts.set(host, attempt);
    try {
      await ended;
      attempt.wasPaired ||= !!(await this.options.peers.get(host));
      const secret = await agree(attempt);
      if (!isCurrent()) throw new LinkError('not_paired');
      this.#pairing.set(host, { secret, expiresAt: Date.now() + INVITE_TTL_MS });
      await this.#link(host).connect(Purpose.pairing);
    } catch (error) {
      if (isCurrent()) {
        // The other device may think it worked. Ending it on both sides never leaves half a pairing.
        await this.unpair(host).catch(() => {
          // The relay is out of reach. This device has still forgotten the other one.
        });
        if (attempt.wasPaired) callApp(() => this.options.onUnpaired?.(host));
      }
      throw error;
    }
    if (isCurrent()) this.#attempts.delete(host);
    return host;
  }

  /** Sends an encrypted message. Resolves once the other device has handled it. */
  async send(peer: string, message: Uint8Array): Promise<void> {
    if (this.#forgetting.has(peer)) throw new LinkError('not_paired');
    return this.#link(peer).send(message);
  }

  /** Ends a pairing, on both devices. */
  async unpair(peer: string): Promise<void> {
    this.#tries.end(peer);
    this.#attempts.delete(peer);
    // Codes this device used before now end too, though nobody has acted on them yet.
    for (const event of this.#forgetting.drop(peer)) {
      if (event.type === 'joined') this.#codes.take(event.invite);
    }
    // Forgotten here first, so the pairing is over even if the relay can't be reached. The relay is told
    // without waiting for that: told later, it would end a new pairing the peer has started since.
    const forgotten = this.#forget(peer);
    await allDone([forgotten, this.#connection().request({ type: 'unpair', peer })]);
  }

  close(): void {
    this.#relay?.close();
  }

  #onEvent(event: RelayEvent): void {
    const isHeld = this.#forgetting.hold(event);
    if (this.#forgetting.size > MAX_FORGETTING) this.close();
    if (isHeld) return;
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
      case 'unpaired': {
        const failed = this.#tries.end(event.peer);
        const attempt = this.#attempts.get(event.peer);
        if (attempt?.hasJoined) this.#attempts.delete(event.peer);
        else if (attempt) attempt.wasPaired = false;
        const tell = () => this.options.onUnpaired?.(event.peer);
        this.#forget(event.peer, () => callApp(tell)).catch(() => {
          // The relay has already dropped the pairing, so the leftover secret opens nothing.
        });
        if (failed) this.#tellFailed(event.peer);
        return;
      }
    }
  }

  /** The relay says this peer has used a code, and lets it send messages from now on. */
  #onJoined(event: Extract<RelayEvent, { type: 'joined' }>): void {
    const { peer, invite } = event;
    if (!this.#codes.has(invite)) {
      this.#refuse(peer);
      return;
    }
    if (this.#tries.end(peer)) {
      // Each code gives one try, so using the next one ends the try before.
      this.#forget(peer).catch(() => {
        // The next try has a secret of its own.
      });
      this.#forgetting.hold(event);
      this.#tellFailed(peer);
      return;
    }
    this.#refusals.delete(peer);
    const opened = this.#codes.take(invite);
    if (!opened) return;
    if ('code' in opened) this.#typed.joined(peer, opened);
    else this.#pairing.set(peer, opened);
    this.#tries.start(peer, invite);
    callApp(() => this.options.onCodeUsed?.(peer));
  }

  /** The code this peer used has ended here, so it has no reason to send anything. */
  #refuse(peer: string): void {
    if (this.#refusals.has(peer)) return;
    // The relay keeps no more codes open than this, so an honest one never gets there.
    if (this.#refusals.size >= MAX_OPEN_INVITES) {
      this.close();
      return;
    }
    const refusal = {};
    this.#refusals.set(peer, refusal);
    const refuse = async () => {
      // A paired device may send already, and stays paired until it gives up itself.
      if (await this.options.peers.get(peer)) return;
      // It may have paired since, or be trying another code, which still counts.
      if (this.#refusals.get(peer) !== refusal || this.#tries.isRunning(peer)) return;
      await this.unpair(peer);
    };
    refuse()
      .catch(() => {
        // It has no secret to pair with, and the relay stops letting it in after five minutes.
      })
      .finally(() => {
        if (this.#refusals.get(peer) === refusal) this.#refusals.delete(peer);
      });
  }

  /** Ends a pairing that a used code started and that hasn't finished. */
  #giveUp(peer: string, invite: string): void {
    if (!this.#tries.isRunning(peer, invite)) return;
    this.unpair(peer).catch(() => {
      // The relay is gone, or a secret can't be deleted that the relay won't let the peer use.
    });
    this.#tellFailed(peer);
  }

  #tellFailed(peer: string): void {
    callApp(() => this.options.onPairingFailed?.(peer));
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
    const isEnded = () => this.#links.get(peer) !== link;
    await this.#connection().request({ type: 'confirm', peer });
    if (isEnded()) throw new LinkError('not_paired');
    const saved = Promise.withResolvers<void>();
    this.#saving.set(peer, saved.promise);
    try {
      await this.options.peers.set(peer, secret);
      // Whatever ended it is waiting for this, and deletes the secret next.
      if (isEnded()) throw new LinkError('not_paired');
    } finally {
      this.#saving.delete(peer);
      saved.resolve();
    }
    this.#refusals.delete(peer);
    this.#tries.end(peer);
    callApp(() => this.options.onPaired?.(peer));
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
      link?.dispose(new LinkError('not_paired'));
      await this.#saving.get(peer);
      await this.options.peers.delete(peer);
    };
    return this.#forgetting.start(peer, forget, onDone);
  }

  #onClosed(): void {
    this.#closed = true;
    for (const link of this.#links.values()) link.dispose(new LinkError('closed'));
    this.#links.clear();
    this.#typed.close();
    const failed = this.#tries.peers();
    for (const peer of failed) {
      this.#tries.end(peer);
      this.#forget(peer).catch(() => {
        // What is left of an old pairing opens nothing until this device connects again.
      });
    }
    for (const peer of failed) this.#tellFailed(peer);
    callApp(() => this.options.onClosed?.());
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

/** Runs the app's own code. If it fails, that is reported as uncaught, and what comes next still runs. */
function callApp(callback: () => void): void {
  try {
    callback();
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}
