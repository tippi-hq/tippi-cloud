import { Hono } from 'hono';
import { addressBlock } from './address-block.js';
import type { Env } from './device-object.js';
import { offeredDeviceId } from './offered-device.js';

export { CodeObject } from './code-object.js';
export { DeviceObject } from './device-object.js';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.text('ok'));

app.get('/v1/connect', async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected a WebSocket', 426);
  }
  const deviceId = offeredDeviceId(c.req.header('Sec-WebSocket-Protocol'));
  if (!deviceId) return c.text('Bad request', 400);
  // Checked before the device's object is reached, because reaching it is what costs money.
  const address = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const { CONNECTIONS_PER_ADDRESS, CONNECTIONS_PER_NETWORK } = c.env;
  const allowed =
    (await CONNECTIONS_PER_ADDRESS.limit({ key: addressBlock(address) })).success &&
    (await CONNECTIONS_PER_NETWORK.limit({ key: addressBlock(address, 48) })).success;
  if (!allowed) return c.text('Too many connections', 429);
  return c.env.DEVICES.getByName(deviceId).fetch(c.req.raw);
});

export default app;
