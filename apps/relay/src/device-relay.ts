import {
  AUTH_TIMEOUT_MS,
  authBytes,
  ClientFrame,
  CloseCode,
  deviceIdFor,
  fromBase64Url,
  MAX_FINDS,
  MAX_FRAME_CHARS,
  parseFrame,
  type RateLimiter,
  type RelayErrorCode,
  type RelayFrame,
  toBase64Url,
} from '@tippi/relay-protocol';
import type { Directory } from './code-directory.js';
import type { DeviceStore } from './device-store.js';

/** What the relay keeps with a connection. It has to survive hibernation. */
export type ConnectionState = { deviceId: string; host: string } & (
  | { status: 'challenged'; nonce: string; since: number }
  | { status: 'ready'; finds: number }
);

/** One WebSocket from the device. */
export interface Connection {
  readonly limiter: RateLimiter;
  state: ConnectionState;
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** Someone using a pairing code. */
export interface Claim {
  readonly invite: string;
  readonly guest: string;
  /** Whether they found the device by the code, or already knew it. */
  readonly found: boolean;
}

/** Another device, as its own relay object. These are the only calls devices make to each other. */
export interface RemoteDevice {
  claimInvite(claim: Claim): Promise<'ok' | RelayErrorCode>;
  deliver(from: string, payload: string): Promise<'ok' | RelayErrorCode>;
  forget(peer: string): Promise<void>;
}

/** Connections that may be signing in as one device at once. */
const MAX_WAITING = 10;

type Request = Exclude<ClientFrame, { type: 'auth' }>;

/** Everything the relay does for one device. Each device has its own instance and its own store. */
export class DeviceRelay implements RemoteDevice {
  constructor(
    private readonly store: DeviceStore,
    private readonly connections: () => Connection[],
    private readonly device: (id: string) => RemoteDevice,
    private readonly directory: Directory,
  ) {}

  /** Greets a new connection. It can do nothing until it proves it is the device it says it is. */
  open(connection: Connection, deviceId: string, host: string): void {
    this.#limitWaiting();
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    connection.state = { status: 'challenged', deviceId, host, nonce, since: Date.now() };
    send(connection, { type: 'challenge', nonce });
  }

  /** Handles one frame from the device. */
  async receive(connection: Connection, raw: unknown): Promise<void> {
    if (!connection.limiter.take(Date.now())) {
      return connection.close(CloseCode.rateLimited, 'Too many messages');
    }
    const tooLong = typeof raw === 'string' && raw.length > MAX_FRAME_CHARS;
    const frame = tooLong ? undefined : parseFrame(ClientFrame, raw);
    if (!frame) return connection.close(CloseCode.badFrame, 'Invalid message');

    if (frame.type === 'auth') return this.#authenticate(connection, frame);
    if (connection.state.status !== 'ready') {
      return connection.close(CloseCode.authFailed, 'Not signed in');
    }
    if (frame.type === 'find') {
      const { state } = connection;
      if (state.finds >= MAX_FINDS) {
        return send(connection, { type: 'error', id: frame.id, code: 'too_many_finds' });
      }
      // Kept with the connection, so letting the relay sleep doesn't bring more tries.
      connection.state = { ...state, finds: state.finds + 1 };
    }
    const result = await this.#handle(connection.state.deviceId, frame);
    if (typeof result === 'object') send(connection, { type: 'found', id: frame.id, ...result });
    else if (result === 'ok') send(connection, { type: 'ok', id: frame.id });
    else send(connection, { type: 'error', id: frame.id, code: result });
  }

  async claimInvite({ invite, guest, found }: Claim): Promise<'ok' | RelayErrorCode> {
    // The code is checked first, so a stranger can't use a made-up one to see who is online.
    if (!this.store.takeInvite(found ? published(invite) : invite, Date.now())) {
      return 'invite_invalid';
    }
    const live = this.#live();
    if (!live) return 'offline';
    const added = this.store.addPendingPeer(guest, Date.now());
    // Told even if there is no room for the guest, because the code on its screen is used up.
    send(live, { type: 'joined', peer: guest, invite });
    if (added !== 'ok') send(live, { type: 'unpaired', peer: guest });
    return added;
  }

  async deliver(from: string, payload: string): Promise<'ok' | RelayErrorCode> {
    if (!this.store.hasPeer(from, Date.now())) return 'not_paired';
    const live = this.#live();
    if (!live) return 'offline';
    send(live, { type: 'message', from, payload });
    return 'ok';
  }

  async forget(peer: string): Promise<void> {
    if (!this.store.hasPeer(peer, Date.now())) return;
    this.store.removePeer(peer);
    const live = this.#live();
    if (live) send(live, { type: 'unpaired', peer });
  }

  async #handle(self: string, frame: Request): Promise<'ok' | { host: string } | RelayErrorCode> {
    const now = Date.now();
    switch (frame.type) {
      case 'invite':
        return this.store.openInvite(frame.invite, now);
      case 'join':
        if (!this.store.hasRoomFor(frame.host, now)) return 'too_many_peers';
        return this.#join(frame.host, { invite: frame.invite, guest: self, found: false });
      case 'publish': {
        const invite = published(frame.invite);
        const opened = this.store.openInvite(invite, now);
        if (opened !== 'ok' || (await this.directory.publish(frame.invite, self))) return opened;
        this.store.takeInvite(invite, now);
        return 'invite_taken';
      }
      case 'find': {
        // Both checked first, or the code would be used up for nothing.
        if (!this.store.hasRoom(now)) return 'too_many_peers';
        if (this.store.hasInvite(published(frame.invite), now)) return 'invite_invalid';
        const host = await this.directory.take(frame.invite);
        if (!host) return 'invite_invalid';
        const joined = await this.#join(host, { invite: frame.invite, guest: self, found: true });
        return joined === 'ok' ? { host } : joined;
      }
      case 'confirm':
        return this.store.confirmPeer(frame.peer, now) ? 'ok' : 'not_paired';
      case 'unpair':
        if (!this.store.hasPeer(frame.peer, now)) return 'ok';
        this.store.removePeer(frame.peer);
        await this.device(frame.peer).forget(self);
        return 'ok';
      case 'send':
        if (!this.store.hasPeer(frame.to, now)) return 'not_paired';
        return this.device(frame.to).deliver(self, frame.payload);
    }
  }

  async #join(host: string, claim: Claim): Promise<'ok' | RelayErrorCode> {
    if (host === claim.guest) return 'invite_invalid';
    const claimed = await this.device(host).claimInvite(claim);
    if (claimed !== 'ok') return claimed;
    const added = this.store.addPendingPeer(host, Date.now());
    // Another request took the last place meanwhile.
    if (added !== 'ok') await this.device(host).forget(claim.guest);
    return added;
  }

  async #authenticate(
    connection: Connection,
    frame: Extract<ClientFrame, { type: 'auth' }>,
  ): Promise<void> {
    const { state } = connection;
    // Checked here and not with a timer, which would keep the relay awake, and billed, for every
    // connection that never signs in. One that only waits lets it sleep.
    const inTime = state.status === 'challenged' && Date.now() - state.since < AUTH_TIMEOUT_MS;
    if (!inTime || !(await isSignedBy(state, frame))) {
      return connection.close(CloseCode.authFailed, 'Sign-in failed');
    }
    // A device has one connection. The newest wins, because an old one may be dead but still open.
    for (const other of this.connections()) {
      if (other.state.status === 'ready') other.close(CloseCode.replaced, 'Connected elsewhere');
    }
    // The secrets behind this device's codes went with its last connection, so they can't work now.
    const closed = this.store.closeInvites();
    connection.state = { status: 'ready', deviceId: state.deviceId, host: state.host, finds: 0 };
    send(connection, { type: 'ready' });
    // Free for others at once, or a device could keep taking more by connecting again and again.
    await Promise.all(
      closed
        .filter((id) => id.startsWith(PUBLISHED))
        .map((id) => this.directory.release(id.slice(PUBLISHED.length), state.deviceId)),
    );
  }

  /**
   * Makes room for one more sign-in. Anyone who knows an ID can start one, so the oldest goes:
   * refusing the newest would let a stranger lock the real device out.
   */
  #limitWaiting(): void {
    const waiting = this.connections()
      .flatMap((connection) => {
        const { state } = connection;
        return state.status === 'challenged' ? [{ connection, since: state.since }] : [];
      })
      .sort((a, b) => a.since - b.since);
    for (const { connection } of waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING + 1))) {
      connection.close(CloseCode.authFailed, 'Too many sign-ins');
    }
  }

  #live(): Connection | undefined {
    return this.connections().find((connection) => connection.state.status === 'ready');
  }
}

async function isSignedBy(
  state: Extract<ConnectionState, { status: 'challenged' }>,
  frame: Extract<ClientFrame, { type: 'auth' }>,
): Promise<boolean> {
  const publicKey = fromBase64Url(frame.publicKey);
  if ((await deviceIdFor(publicKey)) !== state.deviceId) return false;
  try {
    const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
    const signed = authBytes(state.host, state.deviceId, state.nonce);
    return await crypto.subtle.verify('Ed25519', key, fromBase64Url(frame.signature), signed);
  } catch {
    // Some 32-byte values aren't valid public keys. Such a device can't sign anything.
    return false;
  }
}

/**
 * How a device stores a published code. `join` can't name one like this, so the only way to use it is
 * `find`, which has a limit.
 */
const PUBLISHED = 'published ';
const published = (invite: string) => `${PUBLISHED}${invite}`;

function send(connection: Connection, frame: RelayFrame): void {
  connection.send(JSON.stringify(frame));
}
