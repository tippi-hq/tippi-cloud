# tippi cloud

The open-source services behind [tippi](https://tippi.dev), which anyone can host themselves.

The first one is the **relay**. It links a user's computers, phones and own servers when they can't
reach each other directly. It needs no account, and it can't read what it carries: devices encrypt
everything end to end, with keys the relay never sees.

**Status: early development.** Nothing here is ready for real data. See
[`docs/roadmap.md`](docs/roadmap.md) for what works today.

## Develop

Requires Node 24.22 or later (`nvm use` reads `.nvmrc`) and pnpm 10.

```sh
pnpm install
pnpm check                          # lint, build, typecheck and test: what CI runs
pnpm --filter @tippi/relay dev      # run the relay locally on Cloudflare's own runtime
```

## Where things are

| Path | What it is |
| --- | --- |
| `apps/relay` | The relay server, for Cloudflare Workers and Docker |
| `packages/protocol` | The messages devices and the relay exchange |
| `packages/client` | What a device runs: identity, pairing and encryption |
| [`docs/self-hosting.md`](docs/self-hosting.md) | How to run your own relay with Docker |
| `docs/` | How it works and why. Start with [`architecture.md`](docs/architecture.md) |

## Contribute

Read [`AGENTS.md`](AGENTS.md) first. It applies to people and coding agents alike. Report security
problems privately: see [`SECURITY.md`](SECURITY.md).

## License

Apache-2.0
