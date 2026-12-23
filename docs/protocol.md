# Protocol

Version 1. This is the whole of what goes over the wire, and why. Changing the handshake, the key
derivation or the message layout needs a new version number.

**Not yet reviewed by an outside expert.** That has to happen before anyone relies on it.

## Goals

An attacker who runs the relay, or sits anywhere on the network, should not be able to:

- read a message, now or later with a quantum computer
- change, forge, replay or reorder messages without being noticed
- pair with a device, or pretend to be one of a pair
- read old messages after stealing a device's long-term keys

What they **can** do:

- see which device IDs talk, when, and roughly how much
- delay or drop messages, end connections, or tell a device it was unpaired
- guess that two IDs belong to one person

A lost message is noticed because no receipt comes back. The gap itself isn't reported.

## Building blocks

| Job | Standard |
| --- | --- |
| Key exchange | X-Wing: X25519 with ML-KEM-768 (`draft-connolly-cfrg-xwing-kem`) |
| Encryption | AES-256-GCM |
| Key derivation and hashing | HKDF-SHA-256, SHA-256 |
| Signatures | Ed25519 |

All of them come from the platform's Web Crypto. Ed25519 is not post-quantum. Every handshake
therefore also needs a secret that only the two devices share, so forging a signature isn't enough to
impersonate one.

## Identity

A device makes one Ed25519 key pair and keeps it. Its **device ID** is the SHA-256 of the public key,
written as base64url (43 characters).

## Talking to the relay

A WebSocket at `/v1/connect`. The device offers two subprotocols, `tippi-relay.v1` and its device ID,
which keeps the ID out of the URL. Frames are JSON, defined in `packages/protocol/src/messages.ts`.

**Signing in**

1. The relay sends `challenge` with 32 random bytes.
2. The device answers `auth` with its public key and a signature over
   `"tippi-relay auth v1\0" + host + "\0" + device ID + nonce`.
3. The relay checks that the key hashes to the ID and that the signature is right, then sends `ready`.

The host is the one in the relay's address, in lower case, with the port unless it is the default.
It is in the signature so that a dishonest relay can't use a device's answer to sign in to another
relay. A device has 10 seconds to sign in; a later answer is refused. Once it has signed in, its
older connection is closed, and so are any pairing codes it had open, because the secrets behind
them went with that connection.

**Requests.** Each has a number, and the relay answers `ok` or `error` with that number.

| Request | Meaning |
| --- | --- |
| `invite` | Open a pairing code |
| `join` | Use a pairing code. Both devices may now talk for five minutes |
| `confirm` | The encrypted pairing worked, so keep this device on my list |
| `unpair` | Remove the pairing on both sides |
| `send` | Pass this payload to a paired device |

| Error | Meaning |
| --- | --- |
| `offline` | The other device isn't connected |
| `not_paired` | One of the two lists doesn't have the other device |
| `invite_invalid` | The code is unknown, expired or used |
| `too_many_invites`, `too_many_peers` | Over the limit |

**Events.** `joined`, `message` and `unpaired` arrive without being asked for.

**Keep-alive.** The device sends the text `ping` and the relay answers `pong`, without waking up.

**Limits**

| Limit | Value |
| --- | --- |
| Encrypted payload | 64 KB |
| Pairing code | works once, for 5 minutes, 5 open at a time |
| Paired devices | 100 per device |
| Messages per connection | 50 a second, bursts of 200. Devices pace themselves at 40, bursts of 100 |
| New connections from one address | about 120 a minute, on Cloudflare in each location. IPv6 counts by /64 |
| Connections waiting to sign in | 10 per device ID. One more closes the oldest |

## Between two devices

The relay carries these as opaque bytes in `send`. Every one starts with the same header:

| Bytes | Field |
| --- | --- |
| 1 | Version: 1 |
| 1 | Kind: hello 1, reply 2, finish 3, welcome 4, record 5, reset 6 |
| 16 | Session ID, random, chosen by the device that starts |

### Handshake

Both devices already share a 32-byte secret: the one in the pairing code when pairing, or the **pair
secret** afterwards.

```
 starter                                                   answerer
    │ hello    purpose, one-time X-Wing public key             │
    ├─────────────────────────────────────────────────────────►│
    │ reply    X-Wing ciphertext, public key, signature        │
    │◄─────────────────────────────────────────────────────────┤
    │ finish   encrypted: public key, signature                │
    ├─────────────────────────────────────────────────────────►│
    │ welcome  encrypted: nothing                              │
    │◄─────────────────────────────────────────────────────────┤
```

- **Purpose** is 1 for pairing and 2 for a session.
- **Transcript** is the SHA-256 of: `"tippi v1 handshake\0"`, purpose, the starter's ID, the
  answerer's ID, the session ID, the hello body and the ciphertext. Every part has a fixed length.
- **Signatures** cover `"tippi v1 responder\0"` or `"tippi v1 initiator\0"`, then the transcript.
  Each device also checks that the public key hashes to the ID it expects.
- **Keys** come from HKDF-SHA-256. The input is the X-Wing secret followed by the shared secret, the
  salt is the transcript, and the label is one of `"tippi v1 initiator to responder\0"`,
  `"tippi v1 responder to initiator\0"` or `"tippi v1 pair secret\0"`.
- **Finish and welcome** use the new keys. They prove that each side worked out the same ones, and so
  that it knows the shared secret. Neither side uses the session before that.
- The one-time X-Wing key is thrown away afterwards, so stolen long-term keys don't open old sessions.

If both devices say hello at once, one handshake has to win, and both must pick the same one. Pairing
beats a session. Otherwise the lower device ID's hello wins. A device that has already sent `finish`
ignores a new hello.

### Records

The body is an 8-byte counter and the AES-256-GCM output. The nonce is four zero bytes and the
counter. The header is authenticated too. Each direction has its own key and its own counter, which
starts at 0 and only goes up. The receiver accepts a counter only if it is higher than the last one it
accepted. A record that fails any check is dropped and doesn't move the counter.

Inside the encryption:

| Bytes | Field |
| --- | --- |
| 1 | Type: message 0, receipt 1. Anything else is dropped |
| 16 | Message ID, random |
| rest | The message. Empty in a receipt |

A receipt goes back once the app has handled the message.

### New keys

Before sending, a device starts a new handshake if its session is an hour old or has encrypted 2^20
records. The session before stays open for a minute, for messages already on their way.

### Reset

A device that gets a record for a session it doesn't know, for example after a restart, answers
`reset`. The sender then agrees new keys. A reset isn't authenticated: a forged one costs a handshake
and nothing else.

## Test vectors

[`packages/client/test-vectors/v1.json`](../packages/client/test-vectors/v1.json) holds a fixed example
of device IDs, relay sign-in, a pairing code, both handshakes, records in both directions and a reset,
with every key and one-time value they used. Bytes are base64url. Every implementation has to match
it, and refuse everything in it that says why it is refused.

- **The parts follow on.** The pairing handshake uses the pairing code's secret, the session handshake
  uses the pair secret that left, and the records belong to that session.
- **Records** come in order: `accepted`, then each of `refused`, then `acceptedAfterRefused`, because a
  refused record changes nothing. Those in `malformed` decrypt, but hold no message or receipt, so
  they are dropped.
- **Signatures** are the ones RFC 8032 gives, which are the same every time. Some libraries, such as
  Apple's CryptoKit, mix in randomness. Their signatures are valid but differ, so with those, check
  that the vectors' signatures are accepted instead of making them again.

`pnpm --filter @tippi/relay-client make-vectors` writes the file again, from code that shares nothing
with the client.

## Pairing

1. The device showing the code makes a 32-byte secret. It opens an `invite` whose ID is
   HKDF-SHA-256 of the secret, labelled `"tippi v1 invite id\0"`. The relay can't work backwards.
2. The QR code holds the version, the relay's address, the device's ID and the secret:
   `tippi://pair?v=1&relay=…&host=…&secret=…`. The ID and the secret are base64url without padding, and
   any other spelling of the same bytes is refused.
3. The other device scans it and sends `join`. The relay uses up the code and tells the first device.
4. The device that scanned the code starts a handshake with purpose 1 and the code's secret. The
   relay doesn't know that secret, so it can't put itself in the middle.
5. Both keep the new pair secret, send `confirm`, and forget the code's secret.

Anyone who sees the code can pair, once. Whoever is first uses it up.

**If pairing fails** after step 3, the device that scanned the code unpairs. One side may already think
it worked, and ending it on both never leaves half a pairing. If that device can't reach the relay
either, the other one keeps a pairing that doesn't answer until they pair again.
