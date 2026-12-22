import { createIdentity, type Identity } from '../src/identity.js';
import { PeerLink, type PeerLinkOptions } from '../src/peer-link.js';

/** What someone in control of the relay does with each message: pass on, change, repeat or drop. */
export type Interference = (bytes: Uint8Array<ArrayBuffer>, from: 'a' | 'b') => Uint8Array[];

export interface Side {
  readonly identity: Identity;
  readonly link: PeerLink;
  readonly received: string[];
  secret: Uint8Array<ArrayBuffer>;
}

/** Two devices joined by a relay that an attacker controls. */
export async function linkedPair(interfere: Interference = (bytes) => [bytes]) {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const identities = { a: await createIdentity(), b: await createIdentity() };
  const sides = {} as { a: Side; b: Side };
  const side = (name: 'a' | 'b', other: 'a' | 'b', overrides: Partial<PeerLinkOptions> = {}) => {
    const received: string[] = [];
    const link = new PeerLink({
      identity: identities[name],
      peer: identities[other].deviceId,
      transmit: async (bytes) => {
        for (const each of interfere(new Uint8Array(bytes), name)) {
          sides[other].link.receive(new Uint8Array(each));
        }
      },
      sharedSecret: async () => sides[name].secret,
      onPairing: async (pairSecret) => {
        sides[name].secret = pairSecret;
      },
      onMessage: async (message) => {
        received.push(new TextDecoder().decode(message));
      },
      ...overrides,
    });
    sides[name] = { identity: identities[name], link, received, secret };
  };
  side('a', 'b');
  side('b', 'a');
  /** Replaces a device's link with a new one, as if its app had restarted. */
  const restart = (name: 'a' | 'b') => side(name, name === 'a' ? 'b' : 'a');
  return { ...sides, sides, restart };
}

export const text = (value: string) => new TextEncoder().encode(value);
