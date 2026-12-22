import { DurableObject } from 'cloudflare:workers';
import {
  AUTH_TIMEOUT_MS,
  CloseCode,
  DeviceId,
  MAX_PEERS,
  RATE_LIMIT,
  RateLimiter,
  type RelayErrorCode,
  SUBPROTOCOL,
} from '@tippi/relay-protocol';
import {
  type Connection,
  type ConnectionState,
  DeviceRelay,
  type RemoteDevice,
} from './device-relay.js';
import { DeviceStore } from './device-store.js';

/** Connections that may be signing in as one device at once. */
const MAX_WAITING = 10;

export interface Env {
  DEVICES: DurableObjectNamespace<DeviceObject>;
}

/** Runs one device's relay on Cloudflare. It sleeps while the device is idle but connected. */
export class DeviceObject extends DurableObject<Env> implements RemoteDevice {
  readonly #relay: DeviceRelay;
  // Lost when the object sleeps, which only ever resets an idle connection's allowance.
  readonly #limiters = new WeakMap<WebSocket, RateLimiter>();
  /** Sign-in deadlines. A running timer keeps the object awake, so each is cancelled when done. */
  readonly #deadlines = new WeakMap<WebSocket, ReturnType<typeof setTimeout>>();
  readonly #stubs = new Map<string, DurableObjectStub<DeviceObject>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const store = new DeviceStore((query, ...params) =>
      ctx.storage.sql.exec(query, ...params).toArray(),
    );
    this.#relay = new DeviceRelay(
      store,
      () => this.#openSockets().map((socket) => this.#connection(socket)),
      (id) => this.#remote(id),
    );
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    const deviceId = offeredDeviceId(request);
    if (!deviceId) return new Response('Bad request', { status: 400 });
    this.#limitWaiting();

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    this.#relay.open(this.#connection(server), deviceId, new URL(request.url).host);
    const deadline = setTimeout(
      () => server.close(CloseCode.authFailed, 'Sign-in timed out'),
      AUTH_TIMEOUT_MS,
    );
    this.#deadlines.set(server, deadline);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'Sec-WebSocket-Protocol': SUBPROTOCOL },
    });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Frames can still arrive after the relay has closed a connection.
    if (socket.readyState !== WebSocket.OPEN) return;
    await this.#relay.receive(this.#connection(socket), message);
  }

  override webSocketClose(socket: WebSocket): void {
    clearTimeout(this.#deadlines.get(socket) ?? null);
  }

  claimInvite(invite: string, guest: string): Promise<'ok' | RelayErrorCode> {
    return this.#relay.claimInvite(invite, guest);
  }

  deliver(from: string, payload: string): Promise<'ok' | RelayErrorCode> {
    return this.#relay.deliver(from, payload);
  }

  forget(peer: string): Promise<void> {
    return this.#relay.forget(peer);
  }

  /** Reaches another device. Cloudflare keeps calls in order only on one stub, so each is reused. */
  #remote(id: string): RemoteDevice {
    const call = async <T>(run: (stub: RemoteDevice) => Promise<T>, ifUnreachable: T) => {
      const stub = this.#stubs.get(id) ?? this.env.DEVICES.getByName(id);
      // Only reached by trying codes on many devices. Real peers just get a new stub.
      if (this.#stubs.size > MAX_PEERS) this.#stubs.clear();
      this.#stubs.set(id, stub);
      try {
        return await run(stub);
      } catch {
        // A stub is unusable once a call on it has failed, for example during a deploy.
        this.#stubs.delete(id);
        return ifUnreachable;
      }
    };
    return {
      claimInvite: (invite, guest) => call((stub) => stub.claimInvite(invite, guest), 'offline'),
      deliver: (from, payload) => call((stub) => stub.deliver(from, payload), 'offline'),
      forget: (peer) => call((stub) => stub.forget(peer), undefined),
    };
  }

  /**
   * Makes room for one more sign-in. Anyone who knows an ID can start one, so the oldest goes:
   * refusing the newest would let a stranger lock the real device out.
   */
  #limitWaiting(): void {
    const waiting = this.#openSockets()
      .flatMap((socket) => {
        const state = stateOf(socket);
        return state?.status === 'challenged' ? [{ socket, since: state.since }] : [];
      })
      .sort((a, b) => a.since - b.since);
    for (const { socket } of waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING + 1))) {
      socket.close(CloseCode.authFailed, 'Too many sign-ins');
    }
  }

  #openSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN && stateOf(socket));
  }

  #connection(socket: WebSocket): Connection {
    const deadline = this.#deadlines.get(socket);
    let limiter = this.#limiters.get(socket);
    if (!limiter) {
      limiter = new RateLimiter(RATE_LIMIT);
      this.#limiters.set(socket, limiter);
    }
    return {
      limiter,
      get state() {
        const state = stateOf(socket);
        if (!state) throw new Error('Connection has no state');
        return state;
      },
      set state(state) {
        socket.serializeAttachment(state);
        if (state.status === 'ready') clearTimeout(deadline ?? null);
      },
      send: (text) => {
        // The device may have dropped off while the relay was working on its request.
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
      },
      close: (code, reason) => socket.close(code, reason),
    };
  }
}

/** Reads the device ID that a connection request offers beside the subprotocol. */
export function offeredDeviceId(request: Request): string | undefined {
  const offered = request.headers.get('Sec-WebSocket-Protocol')?.split(',') ?? [];
  const [protocol, deviceId, ...rest] = offered.map((value) => value.trim());
  if (protocol !== SUBPROTOCOL || rest.length > 0) return undefined;
  return DeviceId.safeParse(deviceId).data;
}

function stateOf(socket: WebSocket): ConnectionState | null {
  return socket.deserializeAttachment();
}
