# apps/mcp — the MCP Worker

The deployed Worker: twenty MCP tools over a Zotero library, stateless Streamable HTTP, one canonical hostname. The root `AGENTS.md` owns the workspace map, the shared rules (take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out) and the commands every workspace runs; this file owns the rules this Worker enforces.

## Before you change anything

- Run `bunx wrangler types` after editing bindings in `wrangler.jsonc`, so `worker-configuration.d.ts` matches reality. Secrets are declared in `src/env.d.ts` because generation order would otherwise decide whether they typecheck.
- `secrets.required` currently names `ZOTERO_API_KEY`, `MCP_AUTH_TOKEN` and `RENDER_TOKEN`. `ZOTERO_KEYRING` is approved for the tenant gate but is deliberately absent until that gate reads it; declaring a secret the code never reads makes `wrangler dev` refuse to start for no gain. It joins `required` in the same change that makes the gate decrypt with it.

## Commands

Run from this directory, or through the root scripts that delegate here.

| Command                | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `bun run dev`          | Local Worker on http://127.0.0.1:8787                                                 |
| `bun run test`         | Vitest inside the real Workers runtime (workerd), ~1s                                 |
| `bun run lint`         | Biome lint + format check for this workspace (`bun run lint:fix` applies fixes)       |
| `bun run typecheck`    | `tsc --noEmit`                                                                        |
| `bun run check`        | typecheck + lint + tests                                                              |
| `bun run verify`       | End-to-end MCP checks against a live endpoint (needs `.dev.vars` or `MCP_AUTH_TOKEN`) |
| `bun run verify:write` | Create/update/trash/restore/delete round trip; opt-in, one library at a time          |
| `bun run cf-typegen`   | Regenerate `worker-configuration.d.ts`                                                |
| `bun run deploy`       | Publish this Worker to Cloudflare                                                     |

## Invariants

- **Reads are `GET` only; writes go through the batched write client.** A tool handler never calls `fetch` against Zotero itself. Reads use the read client in `src/zotero.ts`; every mutation goes through that same module's write client, which owns batching (at most 50 objects per `POST`), concurrency (`ZOTERO_MAX_CONCURRENCY`) and version handling. Ad-hoc writes in a tool bypass all three, so there are none. Two tools store something outside Zotero, both in the `PDF_BUCKET` R2 binding and neither changing anything in Zotero: `zotero_download_pdf` GETs the attachment through the same read client and puts a copy of the whole file in R2, and `zotero_pdf_pages` POSTs those same bytes to the page renderer in `src/render.ts` (a separate service at `RENDER_URL`, authenticating with the `RENDER_TOKEN` secret) and puts each returned PNG beneath the download's key. The renderer is the only non-Zotero upstream; a 4xx from it is relayed, a dead connection or 504 is reported as "rendering unavailable", never retried, and a 401 as a deployment fault.
- **The library is a routing argument, not a deployment constant.** Every tool takes an optional `library` and resolves its target from it: omitted means the configured default (`ZOTERO_LIBRARY_TYPE`/`ZOTERO_LIBRARY_ID`, falling back to the account's own library), `user`/`me`/`mine`/the account id mean the account's own library, and a numeric id or a group name mean that group. The target is resolved once, explicitly, and passed down; no code path derives a library on its own. A `/users/<id>` prefix where a `/groups/<id>` was meant reads or writes the wrong library and still returns `200`, which is the failure this prevents.
- **The key's reach is the server's reach.** The key is expected to hold write access on every group, so every group is addressable and a leaked token reaches all of them, not one library. `zotero_libraries` is the only inventory of what is reachable: a name that matches nothing must return that list, and a numeric id is the only unambiguous way to name a group.
- **Every write is versioned.** A request that modifies an existing object sends `If-Unmodified-Since-Version`; omitting it is `428`, and a stale version is `412`. A `412` is retried by re-reading the object once and re-applying the change — bounded at one retry, never looped, and never resolved by dropping the header.
- **Permanent delete is never the default.** `DELETE /items/<key>` is unrecoverable: afterwards the item is absent from the library, from `?includeTrashed=1` and from `/items/trash`. Trash (`PATCH {"deleted": 1}`, reversible with `{"deleted": 0}`) is the normal removal, so `zotero_delete_item` and `zotero_delete_collection` require a `confirm` argument that must match the target exactly, and refusing a mismatch is a pass, not a bug.
- **A write is not done until it has been read back.** Success means a subsequent `GET` of the affected object shows the change, not that the write call returned `200`.
- **Writes can be switched off.** `ZOTERO_WRITE_ENABLED="false"` is a supported state, not a misconfiguration: the twelve read tools keep working and every write tool refuses. It is the one switch that is global — the `library` argument cannot narrow it — so a deployment whose key reaches a shared group library belongs in that state unless every caller is trusted with that group.
- **Fail closed.** A missing `MCP_AUTH_TOKEN` returns `500`; it must never mean an unauthenticated server.
- **No signature is verified here.** An OAuth bearer is validated only by `AUTH.validateToken` over the Service Binding, which returns the props and audience; the Worker accepts exactly that result (the resource server still refuses an audience that is not `MCP_RESOURCE`) and never parses or verifies a token itself. The binding is asked about `MCP_RESOURCE` and never about the issuer. A presented OAuth bearer is routed to the resource server only when `TENANCY_MODE` is on: it is validated into a tenant principal, and with tenancy off there is no tenant to resolve it into, so it falls through to the deployment credential check instead of reaching the tenant gate with no keyring. A request with no credential reaches the challenge in every mode. The hand-provisioned tenant token stays a separate credential until M3 removes it; see `docs/04-two-credentials.md`.
- **One canonical hostname.** `zotero-mcp.syn-forge.com` is the only endpoint documented or configured anywhere. The production `*.workers.dev` host exists solely to 308-redirect to it, preserving method and body, because an MCP client may still be configured with the old URL; preview URLs are deliberately exempt so a version can be exercised before it is promoted. Note that a hostname branch cannot be tested through `SELF.fetch` — the workerd pool rewrites the request host to `example.com`, so every such test calls the handler with a real `Request` instead.
- **Stateless.** No `Mcp-Session-Id` is issued and no server-initiated stream is opened. `GET /mcp` is `405` by design.
- **Hand-rolled JSON-RPC.** No MCP SDK dependency. Protocol changes are made in `src/mcp.ts`; `scripts/verify.mjs` checks the protocol edges and `scripts/verify-write.mjs` checks the write surface claims.

## Verifying a change

`bun run check` proves types, lint and the request path inside workerd, with Zotero stubbed. `bun run verify` proves the real read integration, the 20-tool catalogue and the protocol edges against a running endpoint. `bun run verify:write` proves the write surface against a live library and mutates real data, so it refuses to start unless it is told `--allow-write` and which library it is writing to. A personal library needs `--library user`; a group must be named explicitly (`--library <id|name>`), must resolve through `zotero_libraries`, and additionally needs `--allow-group-write`. The script prints the library it resolved before the first write, and every tool call it makes names that library explicitly, so the deployment default never decides where a write lands. Never write to a group by default: a bad run there damages records other people can see.

### Test-runtime notes

- `@cloudflare/vitest-plugin` replaced `@cloudflare/vitest-pool-workers`; it exports `cloudflareTest` as a Vite plugin, and the old `defineWorkersConfig` helper is gone.
- The plugin bundles its own workerd, which lags wrangler's, so `vitest.config.ts` pins `miniflare.compatibilityDate` to a date that runtime supports. Raising `wrangler.jsonc`'s compat date without checking that pin breaks the suite with a `compatibility date ... newest date supported` error.
- There is no `fetchMock` export in this version. Zotero is stubbed with `vi.stubGlobal('fetch', ...)`, which works inside workerd.
- `tests/` holds this Worker's behaviour only, and `docs/` its documentation. A module owned by `@zmcp/core` is tested in `packages/core/tests`, beside the code it exercises, and documented in `packages/core/docs`; `bun run check` at the root runs both suites.
