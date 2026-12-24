import { DurableObject } from 'cloudflare:workers';
import {
  MAX_PEERS,
  RATE_LIMIT,
  RateLimiter,
  type RelayErrorCode,
  SUBPROTOCOL,
} from '@tippi/relay-protocol';
import { type CodeObject, directoryOf } from './code-object.js';
import {
  type Claim,
  type Connection,
  type ConnectionState,
  DeviceRelay,
  type RemoteDevice,
} from './device-relay.js';
import { DeviceStore } from './device-store.js';
import { offeredDeviceId } from './offered-device.js';
import type { AppleSignIn } from './push/apple-sign-in.js';
import type { PushSecrets } from './push/env.js';
import type { PhoneObject } from './push/phone-object.js';

export interface Env extends PushSecrets {
  DEVICES: DurableObjectNamespace<DeviceObject>;
  CODES: DurableObjectNamespace<CodeObject>;
  PHONES: DurableObjectNamespace<PhoneObject>;
  CONNECTIONS_PER_ADDRESS: RateLimit;
  CONNECTIONS_PER_NETWORK: RateLimit;
  REGISTRATIONS_PER_ADDRESS: RateLimit;
  REGISTRATIONS_PER_NETWORK: RateLimit;
  APPLE_SIGN_IN: DurableObjectNamespace<AppleSignIn>;
}

/** Runs one device's relay on Cloudflare. It sleeps while the device is idle but connected. */
export class DeviceObject extends DurableObject<Env> implements RemoteDevice {
  readonly #relay: DeviceRelay;
  // Lost when the object sleeps, which only ever resets an idle connection's allowance.
  readonly #limiters = new WeakMap<WebSocket, RateLimiter>();
  readonly #stubs = new Map<string, DurableObjectStub<DeviceObject>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // This database holds one device only, so its rows don't need to say which.
    const store = new DeviceStore('', (query, ...params) =>
      ctx.storage.sql.exec(query, ...params).toArray(),
    );
    this.#relay = new DeviceRelay(
      store,
      () => this.#openSockets().map((socket) => this.#connection(socket)),
      (id) => this.#remote(id),
      directoryOf(env.CODES),
    );
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    const deviceId = offeredDeviceId(request.headers.get('Sec-WebSocket-Protocol'));
    if (!deviceId) return new Response('Bad request', { status: 400 });

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    this.#relay.open(this.#connection(server), deviceId, new URL(request.url).host);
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

  claimInvite(claim: Claim): Promise<'ok' | RelayErrorCode> {
    return this.#relay.claimInvite(claim);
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
      claimInvite: (claim) => call((stub) => stub.claimInvite(claim), 'offline'),
      deliver: (from, payload) => call((stub) => stub.deliver(from, payload), 'offline'),
      forget: (peer) => call((stub) => stub.forget(peer), undefined),
    };
  }

  #openSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN && stateOf(socket));
  }

  #connection(socket: WebSocket): Connection {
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
      },
      send: (text) => {
        // The device may have dropped off while the relay was working on its request.
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
      },
      close: (code, reason) => socket.close(code, reason),
    };
  }
}

function stateOf(socket: WebSocket): ConnectionState | null {
  return socket.deserializeAttachment();
}
