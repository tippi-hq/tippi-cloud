# Architecture

The relay links a user's computers, phones and own servers when they can't reach each other directly.
It is the first service in tippi cloud, and anyone can host it.

## Parts

| Part | Runs on | Does |
| --- | --- | --- |
| `apps/relay` | Cloudflare Workers, or Node in Docker | Signs devices in, records pairings, passes on encrypted messages |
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

- **It stores two things:** which devices this one is paired with, and its open pairing codes. A
  pairing code is stored by an ID that can't be turned back into the code. For a code that people type,
  the ID gives away its name, and never its secret. Messages are never stored.
- **Both lists must agree.** Device A's side checks that B is on A's list, and B's side checks that
  A is on B's, before anything is delivered.
- **The behaviour is in `device-relay.ts`, `device-store.ts` and `code-directory.ts`,** which know
  nothing about where they run. Both versions below use them, and the same end-to-end tests run against both.

### On Cloudflare

- **One Durable Object per device**, named by the device's ID. It holds the device's connection and
  its own small SQLite database, so there is no central table of users.
- **One Durable Object per typed code**, named by the code's ID, says which device is showing it. It
  deletes itself after five minutes.
- **Idle devices cost nothing.** Connections use WebSocket hibernation: the object sleeps and the
  connection stays open. That includes one that never signs in, so no timer may run while it waits.
- `device-object.ts` and `code-object.ts` connect the shared code to Cloudflare, and `worker.ts` routes to it.

- **One Durable Object per wake key**, in `src/push/`, holds the push token of a phone that one machine may
  wake. Only this version has it, because only tippi's own relay has the keys for it:

  | Secret, set with `wrangler secret put` | What it is |
  | --- | --- |
  | `APNS_KEY`, `APNS_KEY_ID` | Apple's key for push notifications, as the `.p8` file's text, and its ID |
  | `APPLE_TEAM_ID` | The team the iPhone app is signed by |
  | `GOOGLE_SERVICE_ACCOUNT` | JSON of a service account that may send with Firebase and read Play Integrity |

  Without them the relay works, and wakes nobody. One more object keeps the token that all copies of the relay
  sign in to Apple with, because Apple refuses one that changes too often.

### In Docker

- **One Node process and one SQLite file** for all devices. Every row says which device it belongs to.
  Connections are in memory, so there can only be one copy running.
- **What Cloudflare does for the hosted relay, `src/node/` does itself:** it caps new connections from
  one address, drops connections that are dead or never sign in, and cuts off a device that stops
  reading before its unsent messages fill the memory.
- **The relay's address comes from its settings,** never from the request. Devices sign that address.
  Believing the request would let a dishonest relay reuse a sign-in here.
- **It speaks plain HTTP.** A proxy in front adds HTTPS. See [`self-hosting.md`](self-hosting.md).

## The device

- **`DeviceLink`** is what the app uses: make a code, pair, send, receive, unpair.
- **`PeerLink`** handles one other device: it agrees keys, renews them, and encrypts.
- **`RelayConnection`** is one signed-in connection. It paces itself to stay under the relay's limit.
- **The app stores the secrets.** The client asks for an identity and a `PeerStore`, and the app puts
  both in secure storage. Whoever holds them can act as the device.

## Installing the client

The client isn't on npm. An app installs it from this repo with pnpm, at a tag. The lockfile records
the exact commit, and pnpm builds it there. The app also has to say where `@tippi/relay-protocol` comes
from, because inside this repo the client takes it from the workspace:

```yaml
# pnpm-workspace.yaml, with the same tag as the app's dependency on @tippi/relay-client
overrides:
  '@tippi/relay-protocol': github:tippi-hq/tippi-cloud#<tag>&path:/packages/protocol
onlyBuiltDependencies:
  - '@tippi/relay-client'
  - '@tippi/relay-protocol'
```

- **Use a tag, not a commit:** this repo's commit IDs are SHA-256, which pnpm 10 doesn't accept there.
- **Never move a tag.** pnpm has no checksum for a package from GitHub, so it trusts GitHub to send the
  commit in the lockfile. If the tag has moved, adding any other package can quietly change one of the
  two. In a lockfile diff, check that both name the same commit. In CI, use `--frozen-lockfile`.
- **It needs this repo's Node version,** 24.22 or later, and its development tools for the build. So the
  first install fails with `--prod` or `--lockfile-only`, and `--ignore-scripts` leaves the client out.

## What the app has to handle

- **Reconnecting.** When the connection drops, `onClosed` fires and the app connects again. A pairing
  code on screen stops working then. Show a new QR code, but a new typed code only when a person asks:
  a relay that drops connections could otherwise guess at one after another.
- **Used codes.** When `onCodeUsed` fires, take the code off the screen. `onPaired` or `onPairingFailed`
  follows within about 15 seconds, unless you cancel or unpair that device first. If it failed, say so,
  because it may have been a guess, and ask before showing another typed one.
- **Codes taken off the screen.** Call `withdrawCodes` when the user closes them, and when `onCodeUsed`
  fires with a second code still showing. Otherwise that one works until it expires. A code still being
  made fails with `code_withdrawn`.
- **Cancelling.** On the device showing the code, call `cancelPairing` when the user cancels. Until it
  resolves, a device that used a code can still get in, whatever the screen says. It fails if the relay
  can't be told, but the pairing has then still ended on this device. A device that was pairing again
  loses its old pairing too.
- **Pairing again.** If `pair` fails once pairing has started, a pairing the two devices had before ends
  too, and `onUnpaired` says so. It can take about a minute to fail when the relay doesn't answer.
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
| A typed code has six of its ten letters for the name | The relay has to find the device without learning enough to pair, and a stranger must not be able to try every name |
| Typed codes have letters only | A phone's keyboard needn't switch, and without digits an O or an I can't be mistaken for one. That leaves fewer codes than digits and letters would, but still far too many to try |
| A phone's app is proven when it registers for pushes, not when it signs in | A computer can't prove what it runs, and the relay can't tell a phone from one. A copy of the app can talk through the relay as any computer can, but nothing can wake it |
| No TURN server | The relay itself carries what a direct link can't |
| Hono on Cloudflare, plain Node in Docker | The Node version has two routes, so a framework would only add code |
