# Host your own relay

One small container and a domain. Everything works as on tippi's own relay. Push
notifications always go through tippi's relay, because only it holds the Apple and Google keys. Your devices
ask it themselves, so there is nothing to set up here.

**Early development:** don't rely on it for real data yet. There is no published image, so you build
it from this repo.

## With Docker Compose

You need a server with Docker, ports 80 and 443 open, and a domain that points at the server.

```sh
git clone https://github.com/tippi-hq/tippi-cloud
cd tippi-cloud/apps/relay
echo "RELAY_HOST=relay.example.com" > .env
docker compose up -d --build
```

Check it with `curl https://relay.example.com/health`, which answers `ok`. Then enter
`wss://relay.example.com` as the relay in tippi. Devices paired through another relay have to pair
again.

The example runs [Caddy](https://caddyserver.com) in front, which gets the HTTPS certificate.

## With your own proxy

Build the image from the top of the repo and put any proxy that handles HTTPS and WebSockets in front:

```sh
docker build -f apps/relay/Dockerfile -t tippi-relay .
docker run -d --restart unless-stopped -v relay-data:/data \
  -e PUBLIC_URL=wss://relay.example.com -e TRUST_PROXY=true \
  -p 127.0.0.1:8080:8080 tippi-relay
```

Keep the proxy's idle timeout for WebSockets above 60 seconds.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `PUBLIC_URL` | none, required | The address devices use, such as `wss://relay.example.com` |
| `TRUST_PROXY` | `false` | Take a connection's address from the last entry of `X-Forwarded-For` |
| `PORT` | `8080` | The port inside the container |
| `DATA_FILE` | `/data/relay.db` | Where the database is |

**`PUBLIC_URL` has to be exactly what devices use.** Each device signs it to sign in, so that no other
relay can reuse the answer.

**`TRUST_PROXY`** must be `true` behind a proxy. Otherwise every device seems to come from the proxy,
and they share one limit on new connections. It must be `false` without one, or anyone can claim any
address. Never publish the relay's own port while it is `true`.

## Data and upkeep

- **What is stored:** which device IDs are paired, and open pairing codes. No messages and no keys.
- **Back up** the `/data` volume. If it is lost, devices have to pair again.
- **Update** with `git pull`, then `docker compose up -d --build`. Devices reconnect by themselves once
  their app does.
- **One container only.** The relay keeps connections in memory, so two copies can't share the work.
- **Logs** are one line a minute with the number of devices, messages, published typed codes and failed
  lookups of them. Nothing about who or what. Many more of the last two than usual can mean that someone
  is trying out codes.
