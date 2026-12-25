# apps/selfhost — Eisora on your own machine

A single-user MCP server for your Zotero library that runs on [Bun](https://bun.sh) with **no Cloudflare account, service or runtime**. It serves the same endpoint and the same twenty tools as the hosted service, because both call one implementation: [`@zmcp/mcp-core`](../../packages/mcp-core/README.md). There are no accounts, no database, no donations, no mail and no quotas here; one bearer token (or, if you turn it on, a Google sign-in with an allow-list) guards one Zotero key.

<<<<<<< HEAD
Images and a compose file are issue #357. Google sign-in for the web connectors in claude.ai and ChatGPT (#358) is built in and off by default. This package is the server they run.
=======
Published images, the compose file and the pull-and-compose setup are in [docs/deployment/01-docker.md](docs/deployment/01-docker.md). Google sign-in for web connectors such as claude.ai is issue #358. This package is the server both of them run.
>>>>>>> origin/main

## Start it

```bash
bun install                                   # once, from the repository root
cd apps/selfhost
cp .env.example .env                          # then edit it
bun run start                                 # or, from the root: bun run --cwd apps/selfhost start
```

Set two things in `.env`: `MCP_AUTH_TOKEN` (generate it with `openssl rand -hex 32`) and `ZOTERO_API_KEY`. The server listens on `http://127.0.0.1:8765/mcp`, reachable from this machine only. It refuses to start, naming the variable, if the token is missing, shorter than 32 characters or still the template placeholder.

Point a local agent at it with the token as a bearer credential:

```bash
curl -s http://127.0.0.1:8765/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The claude.ai and ChatGPT web connectors connect from the vendors' servers: they cannot reach `localhost` and cannot send a bearer token. A local agent (Hermes, Claude Code, Codex) keeps using the token; for the web connectors turn on Google sign-in, below.

Behind a reverse proxy, set `ALLOWED_HOSTS` to the public name and make the proxy preserve the public `Host` header; `X-Forwarded-Host` is not trusted (see [docs/security/01-request-path.md](docs/security/01-request-path.md#behind-a-reverse-proxy)).

`zotero_download_pdf` stores the PDF copy and returns its summary, but no download link: links are made by the hosted service's `McpHost`, which this server does not provide. The tool's own description still mentions a link, because that text is the shared catalogue's.

## Google sign-in, for the claude.ai and ChatGPT web connectors (optional)

Off by default. With `MCP_AUTH_MODE=oauth` the server becomes an OAuth 2.1 authorization server in front of `/mcp`, and a person signs in with **their own Google account**, through **an OAuth client you create in your own Google Cloud project**. No Cloudflare account or service is involved; nothing is hosted for you.

```bash
MCP_AUTH_MODE=oauth
PUBLIC_BASE_URL=https://zotero.example.com   # the https address clients reach; a proxy there must keep the Host header
GOOGLE_CLIENT_ID=...                         # from your Google OAuth client; redirect URI <PUBLIC_BASE_URL>/oauth/google/callback
GOOGLE_CLIENT_SECRET=...
OAUTH_ALLOWED_EMAILS=you@example.com         # required: exactly who may sign in; empty or missing is a refusal to start
```

- **The allow-list is the access control.** Everyone on it reaches your whole Zotero library through your one key. Matching is on the verified email Google reports, and the first sign-in pins Google's account id for that address.
- **In `oauth` mode the static `MCP_AUTH_TOKEN` is not read and not accepted**, even if it is still in your `.env`: a token never expires and belongs to no account. `MCP_AUTH_MODE=both` keeps it working beside the sign-in, for a local agent on the same server, and is a deliberate choice. `MCP_AUTH_MODE=bearer` (the default) is exactly the server described above.
- A consent page on your server comes before any code is issued. Registration, consent, sign-in and the token endpoint answer callers with no credential, so each is bounded in body size, request rate and stored entries.

**It has not been tried from the real claude.ai or ChatGPT web apps, and not against real Google.** The author had no Google client and no public address; it was run against a stand-in Google with `mcpjam` as the client. [docs/sign-in/01-connect-claude-and-chatgpt.md](docs/sign-in/01-connect-claude-and-chatgpt.md) is the guide (the Google client, https, adding the connector in each app, troubleshooting) and says what was and was not checked.

## Configuration

| Variable                                                    | Required         | Default             | Meaning                                                                                                                          |
| ----------------------------------------------------------- | ---------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_TOKEN`                                            | `bearer`, `both` |                     | The bearer token. At least 32 characters, not a placeholder, different from the Zotero key. Not read when `MCP_AUTH_MODE=oauth`. |
| `ZOTERO_API_KEY`                                            | yes              |                     | Your Zotero Web API key.                                                                                                         |
| `MCP_AUTH_MODE`                                             | no               | `bearer`            | `bearer`, `oauth` (Google sign-in only) or `both`. Any sign-in variable below is refused in `bearer`.                            |
| `PUBLIC_BASE_URL`                                           | `oauth`, `both`  |                     | The public `https` origin, no path (`http` only for localhost). Its host is allowed as a `Host`.                                 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                  | `oauth`, `both`  |                     | Your own Google OAuth client. The secret is never logged.                                                                        |
| `OAUTH_ALLOWED_EMAILS`                                      | `oauth`, `both`  |                     | Exact Google addresses that may sign in, at most 50. Empty or missing refuses to start.                                          |
| `OAUTH_REDIRECT_HOSTS`                                      | no               | unset               | More `https` hosts a connector may be sent back to, besides `claude.ai` and `chatgpt.com`.                                       |
| `OAUTH_STATE_DIR`                                           | no               | `<STORE_DIR>/oauth` | Registered apps, hashes of tokens and pinned account ids. Keep it on a volume.                                                   |
| `ZOTERO_WRITE_ENABLED`                                      | no               | `false`             | Exactly `true` turns the eight write tools on. Anything but `true` or `false` is refused at start.                               |
| `BIND_ADDRESS`                                              | no               | `127.0.0.1`         | Address to listen on. A container sets `0.0.0.0`.                                                                                |
| `PORT`                                                      | no               | `8765`              | Port to listen on.                                                                                                               |
| `ALLOWED_HOSTS`                                             | no               | loopback only       | Extra host names the server answers to (comma separated): a reverse proxy's name, a compose service.                             |
| `STORE_DIR`                                                 | no               | `./data`            | Where PDF copies live.                                                                                                           |
| `MAX_BODY_BYTES`                                            | no               | `1048576`           | Largest request body; a bigger one is `413`.                                                                                     |
| `RENDER_URL`, `RENDER_TOKEN`                                | no               | unset               | The page renderer, [`apps/render`](../render/README.md). Both or neither.                                                        |
| `ZOTERO_LIBRARY_TYPE`, `ZOTERO_LIBRARY_ID`                  | no               | account's own       | Default library for calls that name none.                                                                                        |
| `ZOTERO_USER_ID`, `ZOTERO_MAX_CONCURRENCY`, `DEFAULT_STYLE` | no               | core default        | Passed to the core unchanged.                                                                                                    |

[docs/configuration/01-environment.md](docs/configuration/01-environment.md) has the rules behind each.

## Read next

- [AGENTS.md](AGENTS.md) — what this workspace enforces
<<<<<<< HEAD
- [docs/security/01-request-path.md](docs/security/01-request-path.md) — token, `Host`/`Origin`, body cap, the `Authenticator` seam
- [docs/security/02-oauth.md](docs/security/02-oauth.md) — Google sign-in: the modes, the library and why it needs no Cloudflare, what is enforced, what was verified
- [docs/sign-in/01-connect-claude-and-chatgpt.md](docs/sign-in/01-connect-claude-and-chatgpt.md) — the guide: Google client, https, Claude and ChatGPT, troubleshooting
=======
- [docs/deployment/01-docker.md](docs/deployment/01-docker.md) — the published images, compose file and assistant setup
- [docs/security/01-request-path.md](docs/security/01-request-path.md) — token, `Host`/`Origin`, body cap, the seam for #358
>>>>>>> origin/main
- [docs/storage/01-object-store.md](docs/storage/01-object-store.md) — PDF copies on a directory, and retention
- [docs/rendering/01-renderer.md](docs/rendering/01-renderer.md) — page rendering, and whether https is required

## Commands

```bash
bun run --cwd apps/selfhost test        # bun test, on Bun: the runtime this ships on
bun run --cwd apps/selfhost typecheck
bun run --cwd apps/selfhost lint
```

Licence: AGPL-3.0-only, as the rest of the repository.
