import { LinkError } from './errors.js';

/**
 * Typed codes that led to a device, or are being looked up. The first are used up, so a relay that finds
 * one again is lying to get another guess. Kept outside the connection, because the relay can end that
 * whenever it likes.
 */
const tried = new Set<string>();

/** Looks a typed code up, unless this device has already had its one try at it. */
export async function tryOnce(
  deviceId: string,
  code: string,
  find: () => Promise<string>,
): Promise<string> {
  const attempt = `${deviceId} ${code}`;
  if (tried.has(attempt)) throw new LinkError('invite_invalid');
  // Noted before anything is awaited, so typing it twice at once is still one try.
  tried.add(attempt);
  try {
    return await find();
  } catch (error) {
    // It led to no device, so nobody has had a try at it.
    tried.delete(attempt);
    throw error;
  }
}
