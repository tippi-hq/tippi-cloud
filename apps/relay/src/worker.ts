import { Hono } from 'hono';
import { type Env, offeredDeviceId } from './device-object.js';

export { DeviceObject } from './device-object.js';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.text('ok'));

app.get('/v1/connect', async (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected a WebSocket', 426);
  }
  const deviceId = offeredDeviceId(c.req.raw);
  if (!deviceId) return c.text('Bad request', 400);
  return c.env.DEVICES.getByName(deviceId).fetch(c.req.raw);
});

export default app;
