# apps/selfhost — rules this server enforces

A single-user MCP server on Bun, on `@zmcp/mcp-core`, with no Cloudflare in it. It holds one Zotero key behind one bearer token, so a mistake here is a stranger reading or writing someone's library. [`README.md`](README.md) is the operator's guide; this file is the rules.

The root `AGENTS.md` owns what is true of every workspace — a worktree for anything that writes, claims in `.work/`, one path per commit, secrets out of the repository, no hand deploys — and all of it applies here. `packages/mcp-core/AGENTS.md` owns the tools, the protocol and the Zotero client; this workspace calls them and never copies them.

## What it owns

- `src/config.ts` — the environment, validated once; the refusals to start.
- `src/auth.ts` — the `Authenticator` seam and the bearer implementation.
- `src/guard.ts` — `Host` and `Origin` validation.
- `src/server.ts` — the request path and `Bun.serve`.
- `src/object-store.ts`, `src/sweep.ts` — the core's `ObjectStore` over a directory, and the retention sweep.
- `src/index.ts` — the entry point and signal handling.
- `tests/` — `bun test`, on Bun, the runtime this ships on; the Workers pool is not used here. `docs/` — one page per concern, in a purpose-named folder.

## Invariants

- **It imports the MCP core and nothing of the hosted service, and a test holds that.** `src/` may import `@zmcp/mcp-core`, `node:*`, `bun` and its own files. No `@zmcp/core`, no other workspace, no `apps/` or `packages/` path, no `cloudflare:*`, no `wrangler`. The reason is the consumer: it starts on a machine that has no D1, no tenants, no mail and no Cloudflare account. `tests/boundary.test.ts` fails the pull request that adds one; do not weaken the scanner, put the dependency behind an interface in the core.
- **The image carries the server, the MCP core and the license and nothing else.** `Dockerfile` builds from the repository root: the install stage takes the root `package.json`, `bun.lock` and only the two workspace manifests, and the runtime stage copies only `apps/selfhost`, `packages/mcp-core` and the root `LICENSE`. No hosted app or `packages/core` reaches the image; `tests/image.test.ts` holds that shape, and `.github/workflows/images.yml` builds the image and greps it for forbidden paths. The root `compose.yaml` and `.env.example` are the distribution pair a Release attaches; `docs/deployment/01-docker.md` is the operator guide.
- **No tool logic is copied.** The only route to a tool is `handleMcpPost`. A tool name appearing in `src/` is a defect, and a test fails on it. A behaviour change to a tool is made in `packages/mcp-core` and reaches this server and the hosted one together.
- **The server does not start without a good token, and never logs it.** `MCP_AUTH_TOKEN` is required, at least 32 characters, not a placeholder, and different from the Zotero key. A refusal names the variable and never quotes the value. No log line, error message or response carries the token, the Zotero key or the renderer token.
- **The credential is compared in constant time and answered the same way every time.** Hash both sides, compare the digests (`timingSafeEqual`); `apps/mcp/src/principal.ts` does the same with a hand-written fold. The `401` body and challenge are identical for a missing header, a wrong token, another scheme and an unknown path, and authentication runs before routing so nothing is learned about which paths exist.
- **`Host` and `Origin` are validated before the token is read.** The MCP spec requires it of a server reachable on a local address. A request whose `Host` is not loopback or in `ALLOWED_HOSTS`, or whose `Origin` is not the same host, is `403`.
- **The body is bounded by counting what arrives,** not by trusting `Content-Length`. `Bun.serve`'s own `maxRequestBodySize` stays at the transport ceiling so the handler, not Bun, answers `413` with the documented JSON after the guard and the token; do not set it to `MAX_BODY_BYTES`.
- **Writes to Zotero are off unless the operator says `true`.** The core leaves writes on when `ZOTERO_WRITE_ENABLED` is absent, so `loadConfig` always passes an explicit `"true"` or `"false"`, and a value that is neither is a refusal. Never default this to on, and never infer it from anything else.
- **It binds loopback unless told otherwise.** `BIND_ADDRESS` defaults to `127.0.0.1`. A wider bind is the operator's choice (a container sets it), and a name other than localhost needs `ALLOWED_HOSTS`.
- **An object key never becomes part of a path.** Keys are hashed to file names, so traversal and name-length cannot happen; files are opened `O_NOFOLLOW` and a linked shard directory is refused; writes are atomic. See `docs/storage/01-object-store.md`. A change to the layout keeps all of that and the tests that plant links and hostile keys.
- **Retention is the core's number.** The sweep calls `isExpired` from the core; this workspace states no second expiry. The sweep is the backstop the core's host interface requires.
- **The renderer is optional.** Without `RENDER_URL` and `RENDER_TOKEN` only `zotero_pdf_pages` is affected. Neither the core nor the renderer requires https; this server accepts `http://` for a renderer on a private network and `docs/rendering/01-renderer.md` says so.
- **Authentication is one seam.** Anything that decides who may call goes through `Authenticator` (`src/auth.ts`). Google sign-in (#358) is a new implementation of it, not edits to `src/server.ts`.
- **No download links.** This host passes no `McpHost`, so `zotero_download_pdf` stores the copy and attaches no link, though the shared tool description still mentions one. Adding links is a change to the core's host interface and to a route here, together, with its own tests.
- **A reverse proxy preserves the public `Host`.** `X-Forwarded-Host` is not read; the public name goes in `ALLOWED_HOSTS`.

## Commands

Run from the repository root, or from this directory.

| Command                                 | Purpose                                                          |
| --------------------------------------- | ---------------------------------------------------------------- |
| `bun run --cwd apps/selfhost start`     | Start the server (needs `MCP_AUTH_TOKEN` and `ZOTERO_API_KEY`)   |
| `bun run --cwd apps/selfhost test`      | `bun test`, ~1s; no network, Zotero and the renderer are stubbed |
| `bun run --cwd apps/selfhost typecheck` | `tsc --noEmit`                                                   |
| `bun run --cwd apps/selfhost lint`      | Biome lint and format check                                      |

The root `bun run test` and `bun run typecheck` run this workspace, so `bun run check` covers it. A green suite proves the request path, the store and the refusals against stubs; it says nothing about the real Zotero API. The proof that the server answers on a real port is the smoke run in the pull request that added it.
