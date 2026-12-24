import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  AUTH_TIMEOUT_MS,
  CloseCode,
  MAX_FRAME_CHARS,
  RATE_LIMIT,
  RateLimiter,
  SUBPROTOCOL,
} from '@tippi/relay-protocol';
import { type WebSocket, WebSocketServer } from 'ws';
import { type Directory, publishCode, releaseCode, takeCode } from '../code-directory.js';
import { type Connection, type ConnectionState, DeviceRelay } from '../device-relay.js';
import { DeviceStore, deleteExpired } from '../device-store.js';
import { offeredDeviceId } from '../offered-device.js';
import { AddressLimiter, addressOf } from './address-limiter.js';
import type { Config } from './config.js';
import { openDatabase } from './database.js';

const SWEEP_MS = 30_000;
const STATS_MS = 60_000;
/** How much may wait in memory for one device that reads slowly, and for all of them together. */
const MAX_UNSENT = 1024 * 1024;
const MAX_UNSENT_IN_TOTAL = 128 * 1024 * 1024;
/** How long a connection may take to finish once the relay is done with it. */
const GOODBYE_MS = 1000;

interface NodeConnection extends Connection {
  readonly socket: WebSocket;
  /** Whether anything came from the device since the last sweep. */
  heard: boolean;
  /** Whether the device took anything it was sent since the last sweep. */
  read: boolean;
}

/** Runs the relay as one Node process. Resolves with a way to stop it, once it is listening. */
export async function startServer(config: Config): Promise<() => Promise<void>> {
  const { sql, close: closeDatabase } = openDatabase(config.dataFile);
  const addresses = new AddressLimiter();
  const connections = new Map<string, Set<NodeConnection>>();
  const unsent = { total: 0 };
  let messages = 0;
  let published = 0;
  let failedLookups = 0;

  const directory: Directory = {
    publish: async (invite, device) => {
      published += 1;
      return publishCode(sql, invite, device, Date.now());
    },
    take: async (invite) => {
      const device = takeCode(sql, invite, Date.now());
      if (!device) failedLookups += 1;
      return device;
    },
    release: async (invite, device) => releaseCode(sql, invite, device),
  };
  // Holds no state of its own, so it is made when needed instead of kept for every device.
  const relayFor = (deviceId: string): DeviceRelay =>
    new DeviceRelay(
      new DeviceStore(deviceId, sql),
      () => [...(connections.get(deviceId) ?? [])].filter(isOpen),
      relayFor,
      directory,
    );

  const accept = (socket: WebSocket, deviceId: string) => {
    const connection = connectionFor(socket, unsent);
    const relay = relayFor(deviceId);
    relay.open(connection, deviceId, config.host);
    const own = connections.get(deviceId) ?? new Set();
    connections.set(deviceId, own.add(connection));

    socket.on('message', (data, isBinary) => {
      connection.heard = true;
      if (!isOpen(connection)) return;
      const text = isBinary ? undefined : data.toString();
      if (text === 'ping') {
        if (connection.limiter.take(Date.now())) socket.send('pong');
        else socket.close(CloseCode.rateLimited, 'Too many messages');
        return;
      }
      messages += 1;
      // Nothing here should fail. If it does, one device reconnects and the others carry on.
      relay.receive(connection, text).catch(() => socket.close(1011, 'Internal error'));
    });
    socket.on('pong', () => {
      connection.heard = true;
    });
    socket.on('close', () => {
      own.delete(connection);
      if (own.size === 0 && connections.get(deviceId) === own) connections.delete(deviceId);
    });
    // The close event always follows, and it does the tidying up.
    socket.on('error', () => undefined);
  };

  const webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_CHARS,
    perMessageDeflate: false,
    handleProtocols: () => SUBPROTOCOL,
  });
  const server = createServer((request, response) => {
    const found = request.method === 'GET' && request.url === '/health';
    response.writeHead(found ? 200 : 404).end(found ? 'ok' : 'Not found');
  });
  server.on('upgrade', (request: IncomingMessage, stream: Duplex, head: Buffer) => {
    stream.on('error', () => stream.destroy());
    const deviceId = offeredDeviceId(request.headers['sec-websocket-protocol']);
    if (request.url !== '/v1/connect') return refuse(stream, '404 Not Found');
    if (!deviceId) return refuse(stream, '400 Bad Request');
    if (!addresses.take(addressOf(request, config.trustProxy), Date.now())) {
      return refuse(stream, '429 Too Many Requests');
    }
    webSockets.handleUpgrade(request, stream, head, (socket) => accept(socket, deviceId));
  });

  const sweep = setInterval(() => {
    try {
      deleteExpired(sql, Date.now());
    } catch (error) {
      // A full disk or a locked file. Expired rows are ignored anyway, so the next sweep can do it.
      console.error(
        `Could not tidy the database: ${error instanceof Error ? error.message : error}`,
      );
    }
    for (const own of connections.values()) for (const each of own) checkOn(each);
  }, SWEEP_MS);
  const stats = setInterval(() => {
    const devices = [...connections.values()].flatMap((own) => [...own]).filter(isSignedIn).length;
    console.log(JSON.stringify({ devices, messages, published, failedLookups }));
    messages = 0;
    published = 0;
    failedLookups = 0;
  }, STATS_MS);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, resolve);
  });

  return async () => {
    clearInterval(sweep);
    clearInterval(stats);
    for (const socket of webSockets.clients) socket.close(1001, 'Relay is restarting');
    const stopped = new Promise((resolve) => server.close(resolve));
    // Devices get a moment to say goodbye. One that has vanished never will.
    setTimeout(() => {
      for (const socket of webSockets.clients) socket.terminate();
      server.closeAllConnections();
    }, GOODBYE_MS).unref();
    await stopped;
    closeDatabase();
  };
}

function connectionFor(socket: WebSocket, unsent: { total: number }): NodeConnection {
  let state: ConnectionState | undefined;
  const connection: NodeConnection = {
    socket,
    heard: true,
    read: true,
    limiter: new RateLimiter(RATE_LIMIT),
    get state() {
      if (!state) throw new Error('Connection has no state');
      return state;
    },
    set state(next) {
      state = next;
    },
    send: (text) => {
      if (socket.readyState !== socket.OPEN) return;
      const waiting = socket.bufferedAmount;
      // When memory is short, only devices that are already behind are dropped.
      if (waiting > MAX_UNSENT || (waiting > 0 && unsent.total > MAX_UNSENT_IN_TOTAL)) {
        socket.terminate();
        return;
      }
      unsent.total += text.length;
      socket.send(text, (error) => {
        unsent.total -= text.length;
        if (!error) connection.read = true;
      });
    },
    close: (code, reason) => socket.close(code, reason),
  };
  return connection;
}

/** Drops connections that are dead or never signed in, so they can't pile up. */
function checkOn(connection: NodeConnection): void {
  const { socket, state } = connection;
  const tooLate = state.status === 'challenged' && Date.now() - state.since >= AUTH_TIMEOUT_MS;
  const stalled = socket.bufferedAmount > 0 && !connection.read;
  if (tooLate || stalled || !connection.heard) {
    socket.terminate();
    return;
  }
  connection.heard = false;
  connection.read = false;
  socket.ping();
}

function isOpen({ socket }: NodeConnection): boolean {
  return socket.readyState === socket.OPEN;
}

function isSignedIn({ state }: NodeConnection): boolean {
  return state.status === 'ready';
}

function refuse(stream: Duplex, status: string): void {
  // Ending only closes our half. A client that never closes its own would keep the socket forever.
  stream.once('finish', () => stream.destroy());
  setTimeout(() => stream.destroy(), GOODBYE_MS).unref();
  stream.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
