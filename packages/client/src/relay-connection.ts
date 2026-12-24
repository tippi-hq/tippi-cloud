import {
  authBytes,
  type ClientFrame,
  DEVICE_PACE,
  parseFrame,
  RateLimiter,
  RelayFrame,
  SUBPROTOCOL,
  toBase64Url,
} from '@tippi/relay-protocol';
import { LinkError } from './errors.js';
import type { Identity } from './identity.js';

const CONNECT_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 30_000;
const PACE_MS = 25;
const REQUEST_TIMEOUT_MS = 15_000;

type RequestFrame = Exclude<ClientFrame, { type: 'auth' }>;
// Applied to each member, because a plain Omit would merge the union into one shape.
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
export type RelayRequest = WithoutId<RequestFrame>;

/** Something the relay tells the device without being asked. */
export type RelayEvent = Extract<RelayFrame, { type: 'joined' | 'message' | 'unpaired' }>;

export interface RelayHandlers {
  onEvent(event: RelayEvent): void;
  onClosed(): void;
}

/** One signed-in connection to the relay. It doesn't reconnect: the app opens a new one. */
export class RelayConnection {
  #nextId = 0;
  #closed = false;
  #answered = true;
  readonly #waiting = new Map<number, PromiseWithResolvers<string | undefined>>();
  readonly #queue: { id: number; text: string }[] = [];
  readonly #limiter = new RateLimiter(DEVICE_PACE);
  #flushing: ReturnType<typeof setTimeout> | undefined;
  readonly #ping: ReturnType<typeof setInterval>;

  private constructor(
    private readonly socket: WebSocket,
    private readonly handlers: RelayHandlers,
  ) {
    // The sign-in message has already used one.
    this.#limiter.take(Date.now());
    this.#ping = setInterval(() => this.#checkAlive(), PING_INTERVAL_MS);
  }

  /** Connects and proves which device this is. */
  static async open(
    relayUrl: string,
    identity: Identity,
    handlers: RelayHandlers,
  ): Promise<RelayConnection> {
    const url = connectUrl(relayUrl);
    const socket = new WebSocket(url, [SUBPROTOCOL, identity.deviceId]);
    const ready = Promise.withResolvers<RelayConnection>();
    let connection: RelayConnection | undefined;
    const timer = setTimeout(() => ready.reject(new LinkError('timeout')), CONNECT_TIMEOUT_MS);

    socket.addEventListener('message', ({ data }) => {
      if (connection) return connection.#receive(data);
      const frame = parseFrame(RelayFrame, data);
      if (frame?.type === 'challenge') {
        signIn(url.host, identity, frame.nonce).then(
          (auth) => socket.send(JSON.stringify(auth)),
          ready.reject,
        );
      } else if (frame?.type === 'ready') {
        connection = new RelayConnection(socket, handlers);
        ready.resolve(connection);
      } else {
        ready.reject(new LinkError('sign_in_failed'));
      }
    });
    socket.addEventListener('close', () => {
      ready.reject(new LinkError('sign_in_failed'));
      if (connection) connection.#onClosed();
    });
    try {
      return await ready.promise;
    } catch (error) {
      socket.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Sends a request. Requests go out in the order they are made. Resolves when the relay agrees. */
  async request(request: Exclude<RelayRequest, { type: 'find' }>): Promise<void> {
    await this.#ask(request);
  }

  /** Uses a published code. Returns the ID of the device showing it. */
  async find(invite: string): Promise<string> {
    const host = await this.#ask({ type: 'find', invite });
    if (!host) throw new LinkError('invite_invalid');
    return host;
  }

  #ask(request: RelayRequest): Promise<string | undefined> {
    if (this.#closed) return Promise.reject(new LinkError('closed'));
    const id = this.#nextId++;
    const answer = Promise.withResolvers<string | undefined>();
    this.#waiting.set(id, answer);
    this.#queue.push({ id, text: JSON.stringify({ ...request, id }) });
    this.#flush();
    return answer.promise;
  }

  close(): void {
    this.socket.close();
    this.#onClosed();
  }

  #receive(data: unknown): void {
    if (data === 'pong') {
      this.#answered = true;
      return;
    }
    const frame = parseFrame(RelayFrame, data);
    switch (frame?.type) {
      case 'ok':
        this.#waiting.get(frame.id)?.resolve(undefined);
        return;
      case 'found':
        this.#waiting.get(frame.id)?.resolve(frame.host);
        return;
      case 'error':
        this.#waiting.get(frame.id)?.reject(new LinkError(frame.code));
        return;
      case 'joined':
      case 'message':
      case 'unpaired':
        this.handlers.onEvent(frame);
        return;
      default:
        // The relay is broken or hostile, so nothing else it says can be relied on.
        this.close();
    }
  }

  /** Sends what is queued, no faster than the relay allows. */
  #flush(): void {
    if (this.#flushing || this.#closed) return;
    while (this.#queue.length > 0 && this.#limiter.take(Date.now())) {
      const next = this.#queue.shift();
      if (next) this.#sendNow(next.id, next.text);
    }
    if (this.#queue.length === 0) return;
    this.#flushing = setTimeout(() => {
      this.#flushing = undefined;
      this.#flush();
    }, PACE_MS);
  }

  #sendNow(id: number, text: string): void {
    this.socket.send(text);
    // Counted from here, so waiting for a turn to send doesn't use up the relay's time to answer.
    const timer = setTimeout(
      () => this.#waiting.get(id)?.reject(new LinkError('timeout')),
      REQUEST_TIMEOUT_MS,
    );
    const done = () => {
      clearTimeout(timer);
      this.#waiting.delete(id);
    };
    this.#waiting.get(id)?.promise.then(done, done);
  }

  #checkAlive(): void {
    if (!this.#answered) {
      this.close();
      return;
    }
    this.#answered = false;
    this.socket.send('ping');
  }

  #onClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#ping);
    clearTimeout(this.#flushing);
    for (const { reject } of this.#waiting.values()) reject(new LinkError('closed'));
    this.#waiting.clear();
    this.#queue.length = 0;
    this.handlers.onClosed();
  }
}

function connectUrl(relayUrl: string): URL {
  const url = new URL('/v1/connect', relayUrl);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  // Messages are encrypted either way, but plain ws:// would show who is talking to whom.
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && local)) {
    throw new TypeError('A relay address must start with wss://');
  }
  return url;
}

async function signIn(host: string, identity: Identity, nonce: string): Promise<ClientFrame> {
  const bytes = authBytes(host, identity.deviceId, nonce);
  const signature = await crypto.subtle.sign('Ed25519', identity.privateKey, bytes);
  return {
    type: 'auth',
    publicKey: toBase64Url(identity.publicKey),
    signature: toBase64Url(new Uint8Array(signature)),
  };
}
