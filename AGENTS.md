# zotero-mcp-worker

Remote MCP server for a Zotero library, on Cloudflare Workers.

## Before you change anything

- Workers APIs and limits move. Retrieve current docs; do not answer from memory. Start at https://developers.cloudflare.com/workers/ and https://modelcontextprotocol.io/specification/latest.
- Run `bunx wrangler types` after editing bindings in `wrangler.jsonc`, so `worker-configuration.d.ts` matches reality. Secrets are declared in `src/env.d.ts` because generation order would otherwise decide whether they typecheck.
- **This project is bun, not npm.** Dependencies, scripts and one-off CLIs go through `bun install`, `bun run <script>` and `bunx <cli>`. `packageManager` pins the version the lockfile was produced with, and `bun.lock` is the lockfile that is committed; there is no `package-lock.json`. Bun itself is a machine-level tool like node, not something this project carries: a fresh machine installs it once, and nothing here needs it added to `PATH` if you call it by path.

## Commands

| Command                | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `bun run dev`          | Local Worker on http://127.0.0.1:8787                                                 |
| `bun run test`         | Vitest inside the real Workers runtime (workerd), ~1s                                 |
| `bun run lint`         | Biome lint + format check (`bun run lint:fix` applies fixes)                          |
| `bun run verify`       | End-to-end MCP checks against a live endpoint (needs `.dev.vars` or `MCP_AUTH_TOKEN`) |
| `bun run verify:write` | Create/update/trash/restore/delete round trip; opt-in, one library at a time          |
| `bun run typecheck`    | `tsc --noEmit`                                                                        |
| `bun run check`        | typecheck + lint + tests                                                              |
| `bun run cf-typegen`   | Regenerate `worker-configuration.d.ts`                                                |
| `bun run deploy`       | Publish to Cloudflare                                                                 |

## Invariants

- **Reads are `GET` only; writes go through the batched write client.** A tool handler never calls `fetch` against Zotero itself. Reads use the read client in `src/zotero.ts`; every mutation goes through that same module's write client, which owns batching (at most 50 objects per `POST`), concurrency (`ZOTERO_MAX_CONCURRENCY`) and version handling. Ad-hoc writes in a tool bypass all three, so there are none. Two tools store something outside Zotero, both in the `PDF_BUCKET` R2 binding and neither changing anything in Zotero: `zotero_download_pdf` GETs the attachment through the same read client and puts a copy of the whole file in R2, and `zotero_pdf_pages` POSTs those same bytes to the page renderer in `src/render.ts` (a separate service at `RENDER_URL`, authenticating with the `RENDER_TOKEN` secret) and puts each returned PNG beneath the download's key. The renderer is the only non-Zotero upstream; a 4xx from it is relayed, a dead connection or 504 is reported as "rendering unavailable", never retried, and a 401 as a deployment fault.
- **The library is a routing argument, not a deployment constant.** Every tool takes an optional `library` and resolves its target from it: omitted means the configured default (`ZOTERO_LIBRARY_TYPE`/`ZOTERO_LIBRARY_ID`, falling back to the account's own library), `user`/`me`/`mine`/the account id mean the account's own library, and a numeric id or a group name mean that group. The target is resolved once, explicitly, and passed down; no code path derives a library on its own. A `/users/<id>` prefix where a `/groups/<id>` was meant reads or writes the wrong library and still returns `200`, which is the failure this prevents.
- **The key's reach is the server's reach.** The key is expected to hold write access on every group, so every group is addressable and a leaked token reaches all of them, not one library. `zotero_libraries` is the only inventory of what is reachable: a name that matches nothing must return that list, and a numeric id is the only unambiguous way to name a group.
- **Every write is versioned.** A request that modifies an existing object sends `If-Unmodified-Since-Version`; omitting it is `428`, and a stale version is `412`. A `412` is retried by re-reading the object once and re-applying the change — bounded at one retry, never looped, and never resolved by dropping the header.
- **Permanent delete is never the default.** `DELETE /items/<key>` is unrecoverable: afterwards the item is absent from the library, from `?includeTrashed=1` and from `/items/trash`. Trash (`PATCH {"deleted": 1}`, reversible with `{"deleted": 0}`) is the normal removal, so `zotero_delete_item` and `zotero_delete_collection` require a `confirm` argument that must match the target exactly, and refusing a mismatch is a pass, not a bug.
- **A write is not done until it has been read back.** Success means a subsequent `GET` of the affected object shows the change, not that the write call returned `200`.
- **Writes can be switched off.** `ZOTERO_WRITE_ENABLED="false"` is a supported state, not a misconfiguration: the twelve read tools keep working and every write tool refuses. It is the one switch that is global — the `library` argument cannot narrow it — so a deployment whose key reaches a shared group library belongs in that state unless every caller is trusted with that group.
- **Fail closed.** A missing `MCP_AUTH_TOKEN` returns `500`; it must never mean an unauthenticated server.
- **One canonical hostname.** `zotero-mcp.syn-forge.com` is the only endpoint documented or configured anywhere. The production `*.workers.dev` host exists solely to 308-redirect to it, preserving method and body, because an MCP client may still be configured with the old URL; preview URLs are deliberately exempt so a version can be exercised before it is promoted. Note that a hostname branch cannot be tested through `SELF.fetch` — the workerd pool rewrites the request host to `example.com`, so every such test calls the handler with a real `Request` instead.
- **Stateless.** No `Mcp-Session-Id` is issued and no server-initiated stream is opened. `GET /mcp` is `405` by design.
- **Local bindings for tests; the deployment is production.** Every test runs inside workerd or against `bun run dev`, and that is where D1, R2 and the Worker itself are exercised. The deployed Worker, the remote D1 database and any migration applied to it are production: no test, verification script or migration command targets them unless the task is explicitly a production operation. `verify` and `verify:write` are the one exception in the other direction — they act on the real Zotero upstream, which is the service under test, and never on a deployed Worker.
- **Hand-rolled JSON-RPC.** No MCP SDK dependency. Protocol changes are made in `src/mcp.ts`; `scripts/verify.mjs` checks the protocol edges and `scripts/verify-write.mjs` checks the write surface claims.
- **Secrets stay out of the repo.** `.dev.vars` is gitignored; deployed values live in Worker secrets.

## Verifying a change

Three levels, cheapest first. `bun run check` runs on every change; the end-to-end level you run depends on what you touched.

| Level                | Command                | What it proves                                                                     | Needs                                                   |
| -------------------- | ---------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Unit and protocol    | `bun run check`        | types, lint, request path and tool shaping inside workerd, ~2s                     | nothing                                                 |
| Read-only end-to-end | `bun run verify`       | the real Zotero read integration, the 20-tool catalogue and the protocol edges     | a running endpoint plus a real key                      |
| Write end-to-end     | `bun run verify:write` | create → read back → update → trash → restore → permanent delete on a live library | a running endpoint, a write-scoped key, a named library |

A green `check` says nothing about upstream behaviour; a green `verify` says nothing about writes; neither replaces the other. `verify` also asserts the tool catalogue and the routing surface: 20 tools, every one declaring `library` as an optional string, and `zotero_libraries` naming at least the account library with a permissions block. `verify:write` mutates real data, so it refuses to start unless it is told `--allow-write` and which library it is writing to. A personal library needs `--library user`; a group must be named explicitly (`--library <id|name>`), must resolve through `zotero_libraries`, and additionally needs `--allow-group-write`. The script prints the library it resolved before the first write, and every tool call it makes names that library explicitly, so the deployment default never decides where a write lands. Never write to a group by default: a bad run there damages records other people can see.

### Test-runtime notes

- `@cloudflare/vitest-plugin` replaced `@cloudflare/vitest-pool-workers`; it exports `cloudflareTest` as a Vite plugin, and the old `defineWorkersConfig` helper is gone.
- The plugin bundles its own workerd, which lags wrangler's, so `vitest.config.ts` pins `miniflare.compatibilityDate` to a date that runtime supports. Raising `wrangler.jsonc`'s compat date without checking that pin breaks the suite with a `compatibility date ... newest date supported` error.
- There is no `fetchMock` export in this version. Zotero is stubbed with `vi.stubGlobal('fetch', ...)`, which works inside workerd.
