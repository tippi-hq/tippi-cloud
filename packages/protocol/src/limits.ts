/** The largest encrypted payload the relay carries in one message. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

/** The largest WebSocket frame: a full payload in base64url, plus the JSON around it. */
export const MAX_FRAME_CHARS = Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3) + 512;

/** How long a pairing code works. */
export const INVITE_TTL_MS = 5 * 60 * 1000;

/** How many pairing codes a device can have open at once. */
export const MAX_OPEN_INVITES = 5;

/** How many published codes one connection can look up. More takes a new connection, and those are limited. */
export const MAX_FINDS = 5;

/** How many devices one device can pair with. */
export const MAX_PEERS = 100;

/** How long a new connection has to prove which device it is. */
export const AUTH_TIMEOUT_MS = 10 * 1000;

/** Messages a connection may send at once, and how fast that allowance refills. */
export const RATE_LIMIT = { burst: 200, perSecond: 50 } as const;

/**
 * How fast a device sends. It stays well under the relay's limit, because a slow network can hold
 * messages back and then deliver them all at once.
 */
export const DEVICE_PACE = { burst: 100, perSecond: 40 } as const;
