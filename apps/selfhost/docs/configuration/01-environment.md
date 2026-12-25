# Environment

`src/config.ts` reads the environment once at start and returns a `Config` or throws a `ConfigError` listing every problem. Nothing is read later and nothing else reads `process.env`.

## Why it refuses instead of guessing

- **`MCP_AUTH_TOKEN`** is required, 32 to 4096 characters, free of whitespace and control characters, with at least eight distinct characters, and not a template value (`change-me`, `example`, `placeholder`, `replace`, `your-…` and similar). `openssl rand -hex 32` passes. The shipped `.env.example` fails by design, and a test holds that. A refusal names the rule and never quotes the value.
  - **Trimming:** whitespace around the value is trimmed, so a `.env` line ending or a copied value with a trailing newline is accepted; whitespace inside the value is refused. The trimmed value is what the bearer check compares.
  - **Upper bound:** 4096 is `MAX_TOKEN_LENGTH`, the same constant the bearer check uses (`auth.ts` imports it from `config.ts`). A longer token could never authenticate, so it is refused at start instead of accepted and then always refused.
- **`ZOTERO_API_KEY`** is required and must differ from the token, so one leaked value does not give up both.
- **`ZOTERO_WRITE_ENABLED`** is `true` or `false`; unset is `false`. The core's own default is the opposite (writes are on unless the variable says `false`), so `loadConfig` always hands the core an explicit `"true"` or `"false"`. A typo such as `yes` or `ture` stops the start rather than choosing a side for a switch that decides what the server may change.
- **`RENDER_URL` and `RENDER_TOKEN`** go together. One without the other is almost always a typo, and the core would only answer "not configured" at the first page request.
- **`ALLOWED_HOSTS`** takes plain host names (no scheme, path or wildcard); a port is dropped, since a rebinding page controls the name and not the port. Loopback names are always allowed.

## Port, store and image tag

- **`PORT`** is the port the server listens on (`8765` when unset); the distribution compose file publishes it on `127.0.0.1` and uses it on both sides of the port mapping.
- **`STORE_DIR`** is the directory where PDF copies live (`./data` when unset); the image sets `/data` and the compose file mounts a named volume there.
- **`IMAGE_TAG`** is the distribution compose file's image version selector (the Git release tag, such as `v0.1.0`); the server never reads it. The Release's `compose.yaml` and `.env.example` pin it to the Release's tag.

## Bind address

Run directly, the server listens on `127.0.0.1`, which the MCP spec asks of a local server. A container needs `BIND_ADDRESS=0.0.0.0` to be reachable through a published port, and then `ALLOWED_HOSTS` for any name other than localhost that callers use. The server never opens a port wider than loopback on its own.

## Bun and `.env`

Bun loads a `.env` from the working directory before the program starts, so `bun run --cwd apps/selfhost start` reads `apps/selfhost/.env`. `.env*` is gitignored; only `.env.example` is tracked.
