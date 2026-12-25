# Environment

`src/config.ts` reads the environment once at start and returns a `Config` or throws a `ConfigError` listing every problem. Nothing is read later and nothing else reads `process.env`.

## Why it refuses instead of guessing

- **`MCP_AUTH_TOKEN`** is required in `bearer` mode (the default) and in `both`; in `oauth` mode it is not read. It is 32 to 4096 characters, free of whitespace and control characters, with at least eight distinct characters, and not a template value (`change-me`, `example`, `placeholder`, `replace`, `your-…` and similar). `openssl rand -hex 32` passes. The shipped `.env.example` fails by design, and a test holds that. A refusal names the rule and never quotes the value.
  - **Trimming:** whitespace around the value is trimmed, so a `.env` line ending or a copied value with a trailing newline is accepted; whitespace inside the value is refused. The trimmed value is what the bearer check compares.
  - **Upper bound:** 4096 is `MAX_TOKEN_LENGTH`, the same constant the bearer check uses (`auth.ts` imports it from `config.ts`). A longer token could never authenticate, so it is refused at start instead of accepted and then always refused.
- **`ZOTERO_API_KEY`** is required and must differ from the token, so one leaked value does not give up both.
- **`ZOTERO_WRITE_ENABLED`** is `true` or `false`; unset is `false`. The core's own default is the opposite (writes are on unless the variable says `false`), so `loadConfig` always hands the core an explicit `"true"` or `"false"`. A typo such as `yes` or `ture` stops the start rather than choosing a side for a switch that decides what the server may change.
- **`RENDER_URL` and `RENDER_TOKEN`** go together. One without the other is almost always a typo, and the core would only answer "not configured" at the first page request.
- **`ALLOWED_HOSTS`** takes plain host names (no scheme, path or wildcard); a port is dropped, since a rebinding page controls the name and not the port. Loopback names are always allowed.

## Signing in with Google (optional)

The default is `MCP_AUTH_MODE=bearer`: the token is the only credential and none of the settings below is read. They exist so the claude.ai and ChatGPT web connectors, which cannot send a static token, can connect. The steps are in [../sign-in/01-connect-claude-and-chatgpt.md](../sign-in/01-connect-claude-and-chatgpt.md) and the design in [../security/02-oauth.md](../security/02-oauth.md).

- **`MCP_AUTH_MODE`** is `bearer`, `oauth` or `both`; unset means `bearer`, and anything else is a refusal. In `oauth` the static token is **not read and not accepted**: a `MCP_AUTH_TOKEN` left in a shared `.env` does nothing, and the startup line says `static token not accepted`. `both` keeps the token working beside Google sign-in and says `static token accepted`. It is a deliberate word, not a default, because a token never expires and belongs to no account.
- **Any sign-in setting set while the mode is `bearer` is a refusal.** It would be ignored, and an operator who thinks Google sign-in protects the server when it does not is worse off than one who is told.
- **`PUBLIC_BASE_URL`** is required, and is the one public name: `https` only (plain `http` is accepted for `localhost`, `127.0.0.1` and `[::1]` so it can be tried on one computer), the origin alone with no path, query, fragment or user name. It is the OAuth issuer, the base of every address the server publishes, and the resource tokens are bound to is `<PUBLIC_BASE_URL>/mcp`. Its host is added to the names the server answers to, so `ALLOWED_HOSTS` need not repeat it; the reverse proxy in front must still pass that host in `Host`, because `X-Forwarded-*` is never read.
- **`GOOGLE_CLIENT_ID`** and **`GOOGLE_CLIENT_SECRET`** are required: one unbroken string each, at most 256 characters, from the Google OAuth client you create. A refusal names the variable and never quotes the value; the secret is never logged.
- **`OAUTH_ALLOWED_EMAILS`** is required: the Google accounts that may sign in, as exact addresses separated by commas, semicolons or spaces, lower-cased and de-duplicated, at most 50. A wildcard, a bare domain or a display name is refused rather than guessed at. **An empty or missing list is a refusal to start, never "everyone".** The match is on the verified email Google reports; the first sign-in of an address pins Google's account id for it.
- **`OAUTH_REDIRECT_HOSTS`** is optional: more `https` host names a connector may be sent back to, as plain names such as `app.example.com`. `claude.ai` and `chatgpt.com` are always allowed, and an app on the same computer (a loopback address) always is. Add a host only if you recognise it: it receives the sign-in code.
- **`OAUTH_STATE_DIR`** is optional and defaults to `<STORE_DIR>/oauth`: where registered apps, hashes of tokens and the pinned account ids are kept, in a directory only the server's user can read. Keep it on a volume, or every restart signs every connector out. It never holds the Zotero key.
## Port, store and image tag

- **`PORT`** is the port the server listens on (`8765` when unset); the distribution compose file publishes it on `127.0.0.1` and uses it on both sides of the port mapping.
- **`STORE_DIR`** is the directory where PDF copies live (`./data` when unset); the image sets `/data` and the compose file mounts a named volume there.
- **`IMAGE_TAG`** is the distribution compose file's image version selector (the Git release tag, such as `v0.1.0`); the server never reads it. The Release's `compose.yaml` and `.env.example` pin it to the Release's tag.
## Bind address

Run directly, the server listens on `127.0.0.1`, which the MCP spec asks of a local server. A container needs `BIND_ADDRESS=0.0.0.0` to be reachable through a published port, and then `ALLOWED_HOSTS` for any name other than localhost that callers use. The server never opens a port wider than loopback on its own.

## Bun and `.env`

Bun loads a `.env` from the working directory before the program starts, so `bun run --cwd apps/selfhost start` reads `apps/selfhost/.env`. `.env*` is gitignored; only `.env.example` is tracked.
