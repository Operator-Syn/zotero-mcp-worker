# apps/selfhost — Eisora on your own machine

A single-user MCP server for your Zotero library that runs on [Bun](https://bun.sh) with **no Cloudflare account, service or runtime**. It serves the same endpoint and the same twenty tools as the hosted service, because both call one implementation: [`@zmcp/mcp-core`](../../packages/mcp-core/README.md). There are no accounts, no database, no donations, no mail and no quotas here; one bearer token guards one Zotero key.

Published images, the compose file and the pull-and-compose setup are in [docs/deployment/01-docker.md](docs/deployment/01-docker.md). Google sign-in for web connectors such as claude.ai is issue #358. This package is the server both of them run.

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

The Claude app's custom-connector screen connects from Anthropic's servers and cannot reach `localhost`; use a local agent (Hermes, Claude Code, Codex), or wait for the public-HTTPS path in #358.

Behind a reverse proxy, set `ALLOWED_HOSTS` to the public name and make the proxy preserve the public `Host` header; `X-Forwarded-Host` is not trusted (see [docs/security/01-request-path.md](docs/security/01-request-path.md#behind-a-reverse-proxy)).

`zotero_download_pdf` stores the PDF copy and returns its summary, but no download link: links are made by the hosted service's `McpHost`, which this server does not provide. The tool's own description still mentions a link, because that text is the shared catalogue's.

## Configuration

| Variable                                                    | Required | Default       | Meaning                                                                                              |
| ----------------------------------------------------------- | -------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_TOKEN`                                            | yes      |               | The bearer token. At least 32 characters, not a placeholder, different from the Zotero key.          |
| `ZOTERO_API_KEY`                                            | yes      |               | Your Zotero Web API key.                                                                             |
| `ZOTERO_WRITE_ENABLED`                                      | no       | `false`       | Exactly `true` turns the eight write tools on. Anything but `true` or `false` is refused at start.   |
| `BIND_ADDRESS`                                              | no       | `127.0.0.1`   | Address to listen on. A container sets `0.0.0.0`.                                                    |
| `PORT`                                                      | no       | `8765`        | Port to listen on.                                                                                   |
| `ALLOWED_HOSTS`                                             | no       | loopback only | Extra host names the server answers to (comma separated): a reverse proxy's name, a compose service. |
| `STORE_DIR`                                                 | no       | `./data`      | Where PDF copies live.                                                                               |
| `MAX_BODY_BYTES`                                            | no       | `1048576`     | Largest request body; a bigger one is `413`.                                                         |
| `RENDER_URL`, `RENDER_TOKEN`                                | no       | unset         | The page renderer, [`apps/render`](../render/README.md). Both or neither.                            |
| `ZOTERO_LIBRARY_TYPE`, `ZOTERO_LIBRARY_ID`                  | no       | account's own | Default library for calls that name none.                                                            |
| `ZOTERO_USER_ID`, `ZOTERO_MAX_CONCURRENCY`, `DEFAULT_STYLE` | no       | core default  | Passed to the core unchanged.                                                                        |

[docs/configuration/01-environment.md](docs/configuration/01-environment.md) has the rules behind each.

## Read next

- [AGENTS.md](AGENTS.md) — what this workspace enforces
- [docs/deployment/01-docker.md](docs/deployment/01-docker.md) — the published images, compose file and assistant setup
- [docs/security/01-request-path.md](docs/security/01-request-path.md) — token, `Host`/`Origin`, body cap, the seam for #358
- [docs/storage/01-object-store.md](docs/storage/01-object-store.md) — PDF copies on a directory, and retention
- [docs/rendering/01-renderer.md](docs/rendering/01-renderer.md) — page rendering, and whether https is required

## Commands

```bash
bun run --cwd apps/selfhost test        # bun test, on Bun: the runtime this ships on
bun run --cwd apps/selfhost typecheck
bun run --cwd apps/selfhost lint
```

Licence: AGPL-3.0-only, as the rest of the repository.
