# Roadmap

Steps are built in order. Each one is usable and tested before the next starts.

| Step | What | State |
| --- | --- | --- |
| 1 | Pairing and encrypted messages through the relay | Built. Live at `relay.tippi.dev` for testing |
| 2 | Docker image for self-hosting, running the same relay code on Node | Built. No published image yet |
| 3 | Direct links between devices with WebRTC, using the relay to set them up | Next |
| 4 | File uploads for when there is no direct link | |
| 5 | Push notifications, App Attest and Play Integrity | Built, not live. Not yet tried with Apple and Google |

Before launch:

- an outside security review of `docs/protocol.md` and the code behind it
- a usage alert on the Cloudflare account, as a backstop against an attack from many addresses

## Requirements for later steps

**Self-hosting**
- Uploads go to the host's own S3-compatible storage.
- Upload limits don't apply to self-hosted relays.

**Direct links**
- Devices try a direct link first and fall back to the relay.
- They find their addresses with Google's and Cloudflare's public STUN servers.
- Messages stay encrypted exactly as they are through the relay.

**Files**
- Over a direct link there is no size limit.
- Otherwise the sender encrypts the file with its own key and uploads it. Only the paired device can
  download it. It is deleted once fetched, or after a day.
- On tippi's own relay, a device can upload 1 GB and 500 files a day.

**Push**
- A push is an empty wake-up ping. The phone fetches the message itself.
- Pushes go through tippi's own relay, which holds the Apple and Google keys. Machines ask it directly,
  whichever relay they use to talk, so a self-hosted relay needs nothing for it.

**Logs**
- Counts only. The Docker image writes them to standard output.

## Out of scope for now

- Accounts
- Storing messages for offline devices
- The secrets vault, which will be a separate service in this repo
