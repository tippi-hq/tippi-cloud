# Protocol

Version 2. This is the whole of what goes over the wire, and why. Changing the handshake, the key
derivation or the message layout needs a new version number.

Version 2 adds [typed codes](#typed-codes) and changes nothing else. What was in version 1 still says
version 1 on the wire, and only the new messages say 2.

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
| Typed codes | CPace with ristretto255 and SHA-512 (`draft-irtf-cfrg-cpace-21`) |

All of them come from the platform's Web Crypto, except ristretto255, which it doesn't have. Ed25519 is not post-quantum. Every handshake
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
them went with that connection. Other devices can use the names of its published codes again.

**Requests.** Each has a number, and the relay answers `ok` or `error` with that number.

| Request | Meaning |
| --- | --- |
| `invite` | Open a pairing code |
| `join` | Use a pairing code. Both devices may now talk for five minutes |
| `publish` | Open a pairing code that only `find` can use |
| `find` | Use a published code. The answer is `found`, with the ID of the device showing it |
| `confirm` | The encrypted pairing worked, so keep this device on my list |
| `unpair` | Remove the pairing on both sides |
| `send` | Pass this payload to a paired device |

| Error | Meaning |
| --- | --- |
| `offline` | The other device isn't connected |
| `not_paired` | One of the two lists doesn't have the other device |
| `invite_invalid` | The code is unknown, expired or used |
| `invite_taken` | This code is already open. Make a new one |
| `too_many_invites`, `too_many_peers`, `too_many_finds` | Over the limit |

**Events.** `joined`, `message` and `unpaired` arrive without being asked for. `joined` comes whenever a
code of this device is used up. If there is no room for the other device, `unpaired` follows at once. Two
requests are refused without using up the code: one from a device whose own list is full, and a `find` for
a code the same device published. If the relay itself fails halfway, a code can be gone without `joined`.

**Keep-alive.** The device sends the text `ping` and the relay answers `pong`, without waking up.

**Limits**

| Limit | Value |
| --- | --- |
| Encrypted payload | 64 KB |
| Pairing code | works once, for 5 minutes, 5 open at a time |
| Codes looked up with `find` | 5 per connection |
| Paired devices | 100 per device |
| Messages per connection | 50 a second, bursts of 200. Devices pace themselves at 40, bursts of 100 |
| New connections from one address | about 120 a minute, on Cloudflare in each location. IPv6 counts by /64 |
| New connections from one IPv6 /48 | about 1,200 a minute, counted the same way |
| Connections waiting to sign in | 10 per device ID. One more closes the oldest |

## Waking a phone

A phone closes its connection when its app isn't open, so a machine with news has to wake it. That goes
through Apple or Google, and only tippi's own relay holds their keys. Machines and phones ask it directly,
over HTTPS, whichever relay they use to talk. A self-hosted relay has nothing to do with it.

1. For each machine, the phone makes a **wake key** of 32 random bytes and registers it with its push token. On
   Android that is Firebase's installation ID.
2. It gives the key to that machine, inside the encrypted link.
3. The machine sends the key to wake the phone. The phone then connects and asks for the news.

| Request, as `POST` with JSON | From | Answer |
| --- | --- | --- |
| `/v1/push/register` with `platform`, `key`, `token`, `proof`, and `keyId` on iOS | Phone | 204. 403: it isn't the tippi app. 429: too often. 502: that can't be checked right now, try again later |
| `/v1/push/wake` with `key` | Machine | 204. 404: no phone has this key any more. 429: too often. 502: try again later |
| `/v1/push/forget` with `key` | Phone | 204 |

- **The push says nothing.** It is the same for everyone. An iPhone has to show something, so it holds one
  sentence for when the app can't fetch the news in time.
- **The key is the permission.** The relay stores only its SHA-256, so what it stores can't wake anyone. A
  phone that unpairs a machine forgets that machine's key.
- **The proof** shows that the app is really tippi's: an attestation from App Attest, or a token from Play
  Integrity. It covers the SHA-256 of `"tippi wake v1\0" + host + "\0" + key + token`. Using it again only
  repeats the same registration, so it needs no challenge. An iPhone app built with Xcode is woken through
  Apple's test servers.
- **What the relay learns:** the push token and the network address of a phone and of the machine that wakes
  it, and when. Not their device IDs, nor what the news is.

| Limit | Value |
| --- | --- |
| Wakes for one key | 20 at once, then one a minute |
| Registrations from one network address | 10 a minute |
| A registration lasts | 90 days. The app registers again every 30 |

## Between two devices

The relay carries these as opaque bytes in `send`. Every one starts with the same header:

| Bytes | Field |
| --- | --- |
| 1 | Version: 1. For code start and code answer: 2 |
| 1 | Kind: hello 1, reply 2, finish 3, welcome 4, record 5, reset 6, code start 7, code answer 8 |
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

[`v2.json`](../packages/client/test-vectors/v2.json) covers [typed codes](#typed-codes): how they are read,
and one exchange with every value in it. Its device IDs are the ones in `v1.json`, which covers the rest.

[`packages/client/test-vectors/v1.json`](../packages/client/test-vectors/v1.json) holds a fixed example
of device IDs, relay sign-in, a pairing code, both handshakes, records in both directions and a reset,
with every key and one-time value they used. In both files, bytes are base64url. Every implementation
has to match them, and refuse everything in them that says why it is refused.

- **The parts follow on.** The pairing handshake uses the pairing code's secret, the session handshake
  uses the pair secret that left, and the records belong to that session.
- **Records** come in order: `accepted`, then each of `refused`, then `acceptedAfterRefused`, because a
  refused record changes nothing. Those in `malformed` decrypt, but hold no message or receipt, so
  they are dropped.
- **Signatures** are the ones RFC 8032 gives, which are the same every time. Some libraries, such as
  Apple's CryptoKit, mix in randomness. Their signatures are valid but differ, so with those, check
  that the vectors' signatures are accepted instead of making them again.

`pnpm --filter @tippi/relay-client make-vectors` writes both files again, from code that shares nothing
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

**The device showing the code gives up** when the pairing hasn't finished 15 seconds after step 3, or as
soon as it can't finish any more. It then unpairs, so the other device can't send it anything either, and
tells its user. A handshake counts only while the code it began with is valid: the time is checked again
when it ends, because a relay can hold a message back.

**If pairing fails** after step 3, the device that scanned the code unpairs, also when it never heard
whether step 3 worked. One side may already think it worked, and ending it on both never leaves half a
pairing. Two devices that were paired before are then no longer paired. The relay tells only devices that
are connected, so if either one is offline at that moment, it can keep a pairing that doesn't answer until
they pair again.

**A code can end early** on the device showing it: withdrawn by its app, or replaced by the next typed
one. The relay doesn't know that. Whoever uses it gets no answer, and is unpaired at once unless the two
were already paired.

## Typed codes

For when a phone can't scan. A typed code has 10 letters, such as `KQOMX-WITPB`, and works like a QR
code: once, for five minutes, and only while the device showing it stays connected.

- **Letters** are the 26 capital ones, each as likely as the others. When reading a code, case,
  spaces and dashes of any kind don't matter, 0 counts as O, and 1 counts as I.
- **The first six are the name.** The relay finds the device by it. **The last four are the secret,**
  which never leaves either device.
- **It is written as two groups of five,** which are easier to read and type. The dash doesn't mark where
  the name ends.
- It doesn't hold a relay's address, so it only works on the relay the phone already uses.

Four letters are far too few to use as a key: whoever sees one message encrypted with them could try all
457,000. CPace turns them into a full-strength key, and lets each side of an exchange test **one**
guess and no more.

1. The device showing the code picks 10 random letters. It sends `publish` with an ID that is
   HKDF-SHA-256 of the name, labelled `"tippi v2 code name\0"`. If the ID is taken, it starts again.
2. The other device works out the same ID and sends `find`. The relay uses up the code, tells the
   first device with `joined`, and answers with the first device's ID.
3. The two run CPace, in the messages below. If the check is wrong, so was the code, and the device that
   typed it unpairs.
4. The device that typed the code starts the handshake with purpose 1, exactly as after a QR code. The
   shared secret is the one CPace gave.

| Message | Body |
| --- | --- |
| code start | The typing device's public share, 32 bytes |
| code answer | The showing device's public share, 32 bytes, then the check, 32 bytes |

**CPace's inputs** are:

- `PRS`: the last four letters, as ASCII
- `CI`: `lv_cat("tippi v2 code", ID of the device that typed, ID of the device showing, name)`, with the
  IDs as 32 bytes each and the name as ASCII
- `sid`: the session ID in the header, which the typing device picks at random
- `ADa` and `ADb`: empty. The typing device is the initiator, A

The **secret** and the **check** are HKDF-SHA-256 of CPace's `ISK`, labelled `"tippi v2 code secret\0"`
and `"tippi v2 code check\0"`. HKDF's salt is empty here and for the name. A share that isn't a valid
point, or that leads to the neutral element, ends the exchange.

**One try.** Each device allows one exchange for each code:

- The device showing it accepts no exchange before `publish` is answered. It takes the code off the
  screen at `joined`, and answers one code start. If pairing then fails, someone may have guessed. It says
  so, and makes the next code only when a person asks. The same goes for a lost connection. If it made
  new codes by itself, a dishonest relay could guess again and again.
- The device showing it has one typed code at a time. A new one ends the one before.
- The device where it was typed doesn't use the same code again, unless `find` found no device. That also
  holds when it is typed twice at once, and after connecting again. The app forgets this when it restarts,
  so typing a used code again after that gives a dishonest relay one more guess.

**What this gives up.** A QR code can't be guessed. With a typed code, each try has a chance of one in
26^4, about 457,000, to pair with a device it shouldn't:

- A stranger has to guess the name first, and each wrong secret uses up a code that a person made. There
  are 26^6 names, about 309 million. Each connection can test ten: five with `find`, and five with
  `publish`, which says when a name is taken. That is 6,000 for one address in the five minutes a code
  lives, so trying them all takes some 51,000 IPv4 addresses, or 5,100 IPv6 /48 networks. Cloudflare counts
  in each of its locations, so someone who reaches many of those needs fewer. This would stop typed codes
  from working for a while. QR codes are not affected.
- A dishonest relay knows the name, so it can try each code once with each of the two devices. Each
  failed try is a pairing that fails in front of the user.

CPace alone doesn't stand up to a quantum computer. The handshake after it does, so a recording can't be
opened later: the code could be worked out from it, but is useless by then. Only an attacker with a
quantum computer *during* the pairing could use it.
