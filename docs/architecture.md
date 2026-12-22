# Architecture

The relay links a user's computers, phones and own servers when they can't reach each other directly.
It is the first service in tippi cloud, and anyone can host it.

## Parts

| Part | Runs on | Does |
| --- | --- | --- |
| `apps/relay` | Cloudflare Workers | Signs devices in, records pairings, passes on encrypted messages |
| `packages/client` | Each device | Holds the keys. Pairs, encrypts, decrypts, talks to the relay |
| `packages/protocol` | Both | Message schemas, limits, encodings and the bytes a device signs to sign in |

```
 device A                        relay                         device B
┌──────────────┐        ┌────────────────────┐        ┌──────────────┐
│ DeviceLink   │  WSS   │ object A  object B │  WSS   │ DeviceLink   │
│  └ PeerLink ─┼────────┼───► ●  ─────► ● ───┼────────┼─► PeerLink   │
└──────────────┘        └────────────────────┘        └──────────────┘
      keys here             never sees keys                 keys here
```

## The relay

- **One Durable Object per device**, named by the device's ID. It holds the device's connection and
  its own small SQLite database, so there is no central table of users.
- **It stores two things:** which devices this one is paired with, and its open pairing codes. A
  pairing code is stored by an ID that can't be turned back into the code. Messages are never stored.
- **Both lists must agree.** Device A's object checks that B is on A's list, and B's object checks
  that A is on B's, before anything is delivered.
- **Idle devices cost nothing.** Connections use WebSocket hibernation: the object sleeps and the
  connection stays open. That includes one that never signs in, so no timer may run while it waits.
- **The behaviour is in `device-relay.ts`,** which knows nothing about Cloudflare. `device-object.ts`
  connects it to Cloudflare. A Docker version will connect the same code to Node.

## The device

- **`DeviceLink`** is what the app uses: make a code, pair, send, receive, unpair.
- **`PeerLink`** handles one other device: it agrees keys, renews them, and encrypts.
- **`RelayConnection`** is one signed-in connection. It paces itself to stay under the relay's limit.
- **The app stores the secrets.** The client asks for an identity and a `PeerStore`, and the app puts
  both in secure storage. Whoever holds them can act as the device.

## What the app has to handle

- **Reconnecting.** When the connection drops, `onClosed` fires and the app connects again. A pairing
  code on screen stops working then, so show a new one.
- **Sending again.** `send` resolves once the other device has handled the message. If it fails, the
  message may or may not have arrived. The app keeps it and sends it again.
- **Repeats.** Because of that, the same message can arrive twice. Give messages an ID of your own.

## Decisions

| Decision | Why |
| --- | --- |
| No accounts or sign-in | A device's key is its identity. There is nothing to sign up for or leak |
| Post-quantum from the first version | Traffic recorded today could be opened by a future quantum computer |
| End-to-end encryption on direct links too | WebRTC's own encryption can't be relied on to be post-quantum yet |
| Nothing stored for offline devices | The sender keeps the message. The relay has nothing to lose or hand over |
| Device IDs stay out of URLs | Proxies and access logs record URLs |
| No TURN server | The relay itself carries what a direct link can't |
| Hono, not NestJS | It is small and runs on both Workers and Node |
