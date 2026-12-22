import { createIdentity, DeviceLink } from '@tippi/relay-client';

// Pairs two new devices through a running relay, sends a message each way and unpairs them.
// Usage: node test/check-relay.ts wss://relay.example.com
const relayUrl = process.argv[2];
if (!relayUrl) throw new Error('Give the address of the relay, such as wss://relay.example.com');

async function connect(address: string) {
  const secrets = new Map<string, Uint8Array<ArrayBuffer>>();
  const received: string[] = [];
  const identity = await createIdentity();
  const link = await DeviceLink.connect({
    identity,
    relayUrl: address,
    peers: {
      get: async (peer) => secrets.get(peer),
      set: async (peer, secret) => void secrets.set(peer, secret),
      delete: async (peer) => void secrets.delete(peer),
    },
    onMessage: async (_peer, message) => void received.push(new TextDecoder().decode(message)),
  });
  return { id: identity.deviceId, link, received };
}

const deadline = setTimeout(() => {
  console.error('The relay did not finish within 30 seconds');
  process.exit(1);
}, 30_000);

const [first, second] = [await connect(relayUrl), await connect(relayUrl)];
await second.link.pair(await first.link.createPairingCode());
await second.link.send(first.id, new TextEncoder().encode('hello'));
await first.link.send(second.id, new TextEncoder().encode('hello back'));
if (first.received[0] !== 'hello' || second.received[0] !== 'hello back') {
  throw new Error('The messages did not arrive');
}
await second.link.unpair(first.id);
first.link.close();
second.link.close();
clearTimeout(deadline);
console.log('Two devices paired and exchanged messages');
