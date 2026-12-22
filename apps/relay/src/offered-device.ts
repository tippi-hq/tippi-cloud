import { DeviceId, SUBPROTOCOL } from '@tippi/relay-protocol';

/** Reads the device ID that a connection request offers beside the subprotocol. */
export function offeredDeviceId(header: string | null | undefined): string | undefined {
  const [protocol, deviceId, ...rest] = (header ?? '').split(',').map((value) => value.trim());
  if (protocol !== SUBPROTOCOL || rest.length > 0) return undefined;
  return DeviceId.safeParse(deviceId).data;
}
