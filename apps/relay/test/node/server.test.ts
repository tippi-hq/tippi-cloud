import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  authBytes,
  CloseCode,
  deviceIdFor,
  MAX_PAYLOAD_BYTES,
  RATE_LIMIT,
  SUBPROTOCOL,
  toBase64Url,
} from '@tippi/relay-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { type Config, readConfig } from '../../src/node/config.js';
import { startServer } from '../../src/node/server.js';

const HOST = 'relay.example.com';
const randomId = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

let folder: string;
let port: number;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'relay-'));
  port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, () => {
      const address = probe.address();
      const free = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(free));
    });
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await rm(folder, { recursive: true });
});

async function start(overrides: Partial<Config> = {}): Promise<void> {
  const dataFile = join(folder, 'relay.db');
  cleanups.push(await startServer({ host: HOST, port, dataFile, trustProxy: false, ...overrides }));
}

function dial(deviceId: string, headers: Record<string, string> = {}): WebSocket {
  const protocols = [SUBPROTOCOL, deviceId];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, protocols, { headers });
  socket.on('error', () => undefined);
  cleanups.push(() => socket.terminate());
  return socket;
}

/** Sends raw text and keeps this side open, as a badly behaved client would. */
async function rawRequest(text: string): Promise<Socket> {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  socket.on('error', () => undefined);
  cleanups.push(() => void socket.destroy());
  await new Promise((resolve) => socket.write(text, resolve));
  return socket;
}

/** Two devices that are paired, with the first one no longer reading. */
async function stalledPair() {
  const [stalled, sender] = [await signIn(), await signIn()];
  const invite = randomId();
  await ask(stalled.socket, { type: 'invite', invite });
  await ask(sender.socket, { type: 'join', host: stalled.id, invite });
  stalled.socket.pause();
  const payload = toBase64Url(new Uint8Array(MAX_PAYLOAD_BYTES));
  const send = () => ask(sender.socket, { type: 'send', to: stalled.id, payload });
  return { stalled, send };
}

/** Whether a new connection is let in, or the status it is refused with. */
function knock(headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const socket = dial(randomId(), headers);
    socket.once('open', () => resolve(101));
    socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
  });
}

const next = (socket: WebSocket) =>
  new Promise<Record<string, unknown>>((resolve) => {
    socket.once('message', (data) => resolve(JSON.parse(data.toString())));
  });
const closed = (socket: WebSocket) =>
  new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));

async function signIn(signedHost = HOST, headers: Record<string, string> = {}) {
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await deviceIdFor(publicKey);
  const socket = dial(id, headers);
  const { nonce } = await next(socket);
  const signed = authBytes(signedHost, id, String(nonce));
  const signature = await crypto.subtle.sign('Ed25519', keys.privateKey, signed);
  const answer = Promise.race([next(socket), closed(socket)]);
  socket.send(
    JSON.stringify({
      type: 'auth',
      publicKey: toBase64Url(publicKey),
      signature: toBase64Url(new Uint8Array(signature)),
    }),
  );
  return { id, socket, answer: await answer };
}

async function ask(socket: WebSocket, request: object) {
  const answer = next(socket);
  socket.send(JSON.stringify({ id: 1, ...request }));
  return answer;
}

describe('signing in', () => {
  it('works for the address in the settings', async () => {
    await start();
    expect((await signIn()).answer).toEqual({ type: 'ready' });
  });

  it("refuses a sign-in for another relay, even if the request claims that relay's name", async () => {
    await start();
    const { answer } = await signIn('other-relay.example', { Host: 'other-relay.example' });
    expect(answer).toBe(CloseCode.authFailed);
  });
});

describe('new connections from one address', () => {
  const many = async (headers: (index: number) => Record<string, string>) => {
    const statuses: number[] = [];
    for (let index = 0; index < 125; index++) statuses.push(await knock(headers(index)));
    return statuses;
  };

  it('are capped, whatever address the client claims to have', async () => {
    await start();
    const statuses = await many((index) => ({ 'X-Forwarded-For': `203.0.113.${index}` }));
    expect(statuses.filter((status) => status === 429)).not.toHaveLength(0);
  });

  it('are counted by the address the proxy reports, when there is one', async () => {
    await start({ trustProxy: true });
    const separate = await many((index) => ({ 'X-Forwarded-For': `203.0.113.${index}` }));
    expect(separate.every((status) => status === 101)).toBe(true);
    // Only the last address comes from the proxy. A client can write anything before it.
    const spoofed = await many((index) => ({ 'X-Forwarded-For': `10.0.0.${index}, 198.51.100.1` }));
    expect(spoofed.at(-1)).toBe(429);
    const withPorts = await many((index) => ({
      'X-Forwarded-For': `198.51.100.2:${5000 + index}`,
    }));
    expect(withPorts.at(-1)).toBe(429);
  });
});

describe('a device that misbehaves', () => {
  it('is closed when it floods pings', async () => {
    await start();
    const { socket } = await signIn();
    const code = closed(socket);
    for (let count = 0; count < RATE_LIMIT.burst * 2; count++) socket.send('ping');
    expect(await code).toBe(CloseCode.rateLimited);
  });

  it('is dropped when it stops reading, so it cannot fill the memory', async () => {
    await start();
    const { send } = await stalledPair();
    let answer: Record<string, unknown> = { type: 'ok' };
    for (let sent = 0; sent < 190 && answer.type === 'ok'; sent++) {
      answer = await send();
    }
    expect(answer).toMatchObject({ type: 'error', code: 'offline' });
  });

  it('is dropped when it takes nothing for a while, even if it still answers pings', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await start();
    // The system holds some data itself, so one device shows how much it takes to be dropped at once.
    const first = await stalledPair();
    let limit = 0;
    while ((await first.send()).type === 'ok') limit++;
    const { stalled, send } = await stalledPair();
    for (let sent = 0; sent < limit - 5; sent++) await send();
    expect(await send()).toMatchObject({ type: 'ok' });
    for (let sweep = 0; sweep < 3; sweep++) {
      stalled.socket.pong();
      await new Promise((resolve) => setTimeout(resolve, 50));
      vi.advanceTimersByTime(30_000);
    }
    expect(await send()).toMatchObject({ type: 'error', code: 'offline' });
  });

  it("can't keep a refused connection open", async () => {
    await start();
    const headers = 'Host: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n';
    const socket = await rawRequest(`GET /nowhere HTTP/1.1\r\n${headers}\r\n`);
    socket.resume();
    await new Promise((resolve) => socket.once('end', resolve));
    // The relay has let go completely, so writing to it now fails.
    const failed = new Promise((resolve) => socket.once('error', resolve));
    const writing = setInterval(() => socket.write('x'), 20);
    await failed;
    clearInterval(writing);
  });

  it("can't stop the relay from shutting down", async () => {
    const dataFile = join(folder, 'relay.db');
    const stop = await startServer({ host: HOST, port, dataFile, trustProxy: false });
    await rawRequest('GET /health HTTP/1.1\r\nHost:');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('a database that is busy', () => {
  it('only delays tidying up', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start();
    const { socket } = await signIn();
    const other = new DatabaseSync(join(folder, 'relay.db'));
    other.exec('BEGIN IMMEDIATE');
    vi.advanceTimersByTime(30_000);
    expect(logged).toHaveBeenCalledOnce();
    other.exec('ROLLBACK');
    other.close();
    expect(await ask(socket, { type: 'invite', invite: randomId() })).toMatchObject({ type: 'ok' });
  });
});

describe('the line logged every minute', () => {
  it('counts devices, messages, codes and lookups that found none, then starts again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await start();
    const [host, guest] = [await signIn(), await signIn()];
    const invite = randomId();
    await ask(host.socket, { type: 'publish', invite });
    await ask(guest.socket, { type: 'find', invite: randomId() });
    await ask(guest.socket, { type: 'find', invite });
    vi.advanceTimersByTime(60_000);
    vi.advanceTimersByTime(60_000);
    expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { devices: 2, messages: 5, published: 1, failedLookups: 1 },
      { devices: 2, messages: 0, published: 0, failedLookups: 0 },
    ]);
  });
});

describe('plain requests', () => {
  it('answer the health check and nothing else', async () => {
    await start();
    const statusOf = async (path: string) =>
      (await fetch(`http://127.0.0.1:${port}${path}`)).status;
    expect(await Promise.all(['/health', '/', '/v1/connect'].map(statusOf))).toEqual([
      200, 404, 404,
    ]);
  });
});

describe('settings', () => {
  it('have sensible defaults', () => {
    expect(readConfig({ PUBLIC_URL: 'wss://relay.example.com' })).toEqual({
      host: HOST,
      port: 8080,
      dataFile: '/data/relay.db',
      trustProxy: false,
    });
  });

  it.each([
    [{}, 'PUBLIC_URL'],
    [{ PUBLIC_URL: 'https://relay.example.com' }, 'PUBLIC_URL'],
    [{ PUBLIC_URL: 'wss://relay.example.com', PORT: 'http' }, 'PORT'],
    [{ PUBLIC_URL: 'wss://relay.example.com', TRUST_PROXY: 'yes' }, 'TRUST_PROXY'],
  ])('that are wrong name what to fix: %j', (settings, name) => {
    expect(() => readConfig(settings)).toThrow(name);
  });
});
