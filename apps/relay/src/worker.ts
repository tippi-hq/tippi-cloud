import { Hono } from 'hono';
import { addressBlock } from './address-block.js';
import type { Env } from './device-object.js';
import { offeredDeviceId } from './offered-device.js';
import { push } from './push/routes.js';

export { CodeObject } from './code-object.js';
export { DeviceObject } from './device-object.js';
export { AppleSignIn } from './push/apple-sign-in.js';
export { PhoneObject } from './push/phone-object.js';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.text('ok'));

// Checked before any object is reached, because reaching one is what costs money.
app.use('/v1/*', async (c, next) => {
  const address = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const { CONNECTIONS_PER_ADDRESS, CONNECTIONS_PER_NETWORK } = c.env;
  const allowed =
    (await CONNECTIONS_PER_ADDRESS.limit({ key: addressBlock(address) })).success &&
    (await CONNECTIONS_PER_NETWORK.limit({ key: addressBlock(address, 48) })).success;
  if (!allowed) return c.text('Too many connections', 429);
  return next();
});

app.get('/v1/connect', async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected a WebSocket', 426);
  }
  const deviceId = offeredDeviceId(c.req.header('Sec-WebSocket-Protocol'));
  if (!deviceId) return c.text('Bad request', 400);
  return c.env.DEVICES.getByName(deviceId).fetch(c.req.raw);
});

app.route('/v1/push', push);

export default app;
