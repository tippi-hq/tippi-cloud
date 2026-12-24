# AGENTS.md

Instructions for every coding agent and human contributor in this repo.

This is public security software. People trust it to carry private messages, and they will read the
code to check that trust. **Every line must earn its place.**

## Read first

Read these before you change anything. They are binding.

| Doc | Governs |
| --- | --- |
| `docs/architecture.md` | The parts, what each may do, and the decisions behind them |
| `docs/protocol.md` | Pairing, encryption and every message on the wire |
| `docs/roadmap.md` | What is built, what is next, and what is out of scope |
| `docs/self-hosting.md` | How people run their own relay. Keep it true when settings change |

If a task needs something these docs don't allow, **stop and propose a change to the doc.** Never
work around a decision in code. If a requirement is unclear, ask. Don't guess.

## Repo layout

```
apps/
  relay/        the relay server: src/ for Cloudflare and shared code, src/node/ for Docker
packages/
  protocol/     wire messages, limits and encodings, shared by the relay and every device
  client/       device side: identity, pairing, encryption, connection to the relay
docs/           the binding docs above
```

- Default to adding to an existing package. A new one needs a reason in the PR.
- No `utils/`, `helpers/` or `common/` folders. Code lives next to the feature that uses it.
- Later services, such as a secrets vault, are separate apps here. They are not part of the relay.

## Commands

| Task | Command |
| --- | --- |
| Install | `pnpm install` |
| Everything CI runs | `pnpm check` |
| Fix formatting | `pnpm format` |
| Test one package | `pnpm --filter @tippi/client test` |
| Run the relay locally | `pnpm --filter @tippi/relay dev` |
| Test a running relay | `pnpm --filter @tippi/relay-client check-relay wss://relay.example.com` |
| Deploy tippi's relay | Run the `deploy` workflow on `main`, only when asked to |
| Build the image | `docker build -f apps/relay/Dockerfile -t tippi-relay .` |

Use the Node version in `.nvmrc`. Older versions lack the post-quantum key exchange. Packages import
each other's build output, so run `pnpm build` after changing `packages/`.

## Security rules

Breaking any of these is a blocking review comment.

- **The relay never sees plaintext or keys.** It must not be able to, even if its operator wants to.
- **The relay stores no messages.** It stores only which devices are paired, open pairing codes, and
  the push tokens of phones that asked to be woken.
- **Log counts only.** Never log message content, keys, secrets, pairing codes, device IDs or IP
  addresses. Keep device IDs out of URLs too, because proxies log those.
- **Never write your own cryptography.** Use the platform's Web Crypto, and `@noble/curves` for the one
  thing it lacks, ristretto255. `packages/client/src/kem.ts`, `handshake.ts`, `session.ts` and `cpace.ts`
  are the only places that combine primitives. The test vectors'
  generator does too, on purpose: it checks the client, so it can't share its code.
- **Changing the handshake, key derivation or message layout needs a new protocol version**, an
  update to `docs/protocol.md` in the same PR, and a human reviewer. Never change version 1 in place
  once it has shipped.
- **Never reuse a nonce.** Each session key has one counter that only goes up.
- **Fail closed.** If a check fails, drop the message or end the session. Never fall back to weaker
  encryption, and never add a switch that turns encryption off.
- **Treat every message as hostile,** from the relay as well as from other devices. Validate it with
  a schema or a strict length check before using it.
- **Only paired devices can reach each other.** Both devices' lists must agree before anything is
  delivered.
- Never commit secrets, `.env` files or `.dev.vars` files.

## Code rules

### Write less
- Solve the requirement in front of you. No speculative options, plugins or abstractions.
- Remove dead code, unused exports and commented-out code in the same PR.
- Three similar lines beat a premature abstraction.
- No `TODO` or `FIXME` without a linked issue.

### TypeScript
- `strict` on. No `any`, `@ts-ignore`, `@ts-expect-error` or `!` assertions. Where one is truly
  unavoidable, add a one-line comment saying why.
- Wire messages are Zod schemas in `packages/protocol`. Derive types from schemas, never the reverse.
- Errors are typed and never swallowed. No empty `catch` without a comment saying why it is safe.
- If a file passes about 300 lines, it is probably doing two things.

### Naming and comments
- Names say what something is, in plain English.
- Comments explain **why**, never what. Exported functions get one short doc line.

### Relay
- Relay behaviour lives in `device-relay.ts`, `device-store.ts` and `code-directory.ts`, with no Cloudflare, Hono or Node
  imports. Both versions run it. Never fix something for one of them only without saying why.
- On Cloudflare, Hono does routing only. In Docker there is no framework.
- On Cloudflare, use the WebSocket Hibernation API, so an idle device costs nothing. State that must survive
  hibernation goes in the socket's attachment or in storage, never only in memory.
- SQL is parameterised. Never build it from strings.

### Client
- Runs in Node and in a phone's web view. Use web standards only: no `node:` imports.

## Dependencies

- Each new one needs a sentence in the PR: why, and why the standard library won't do.
- Pin exact versions and commit the lockfile.
- Licences: MIT, BSD, ISC or Apache-2.0. No GPL, AGPL, MPL, SSPL or "source-available" code.
- `packages/client` and `packages/protocol` ship inside the tippi apps. Keep them tiny.
- `@noble/post-quantum` is for tests only: it has had no outside audit. `libsodium-wrappers-sumo` is too,
  because it is over 1 MB.

## Tests

- Every behaviour change ships with a test. Every bug fix ships with a test that failed before it.
- Test behaviour, not implementation.
- Security rules need tests that attack them: a tampered message, a replay, a stranger, a reused code.
- Relay tests run in Cloudflare's own runtime. End-to-end tests run two real clients through each real
  local relay: Cloudflare's and the one in the Docker image. Don't mock the crypto or the relay.

## Workflow

1. Work on a branch, never on `main`. One concern per PR.
2. Use Conventional Commits: `feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`.
3. Before you say you're done, run `pnpm check` and make sure it passes.
4. Re-read your own diff. Remove debug code, stray files and noise.
5. Get a code review from another agent or person, and fix what it finds.
6. Open a PR that says what changed, why, and how it was tested. Update the docs in the same PR.

Don't:
- deploy, or change anything in a Cloudflare account, without being asked to
- silence a failing test, lint rule or type error to make CI pass
- reformat code you aren't otherwise changing
- discuss a suspected vulnerability in a public issue or PR (see `SECURITY.md`)

## Tooling

Change these only through a docs update.

| Purpose | Tool |
| --- | --- |
| Relay on Cloudflare | Hono on Workers with Durable Objects |
| Relay in Docker | Node's own HTTP server and SQLite, with `ws` for WebSockets. Bundled by esbuild |
| Validation | Zod |
| Package manager | pnpm workspaces |
| Lint and format | Biome |
| Tests | Vitest, with Cloudflare's plugin for the relay |
| Runtime for tools and the desktop client | Node 24.22 or later |
