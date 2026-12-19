# zotero-mcp-worker

Remote MCP server for a Zotero library, on Cloudflare Workers.

## Before you change anything

- Workers APIs and limits move. Retrieve current docs; do not answer from memory. Start at https://developers.cloudflare.com/workers/ and https://modelcontextprotocol.io/specification/latest.
- Run `npx wrangler types` after editing bindings in `wrangler.jsonc`, so `worker-configuration.d.ts` matches reality. Secrets are declared in `src/env.d.ts` because generation order would otherwise decide whether they typecheck.

## Commands

| Command                | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `npm run dev`          | Local Worker on http://127.0.0.1:8787                                                 |
| `npm test`             | Vitest inside the real Workers runtime (workerd), ~1s                                 |
| `npm run lint`         | Biome lint + format check (`npm run lint:fix` applies fixes)                          |
| `npm run verify`       | End-to-end MCP checks against a live endpoint (needs `.dev.vars` or `MCP_AUTH_TOKEN`) |
| `npm run verify:write` | Create/update/trash/restore/delete round trip; needs `--allow-write`, a user library  |
| `npm run typecheck`    | `tsc --noEmit`                                                                        |
| `npm run check`        | typecheck + lint + tests                                                              |
| `npm run cf-typegen`   | Regenerate `worker-configuration.d.ts`                                                |
| `npm run deploy`       | Publish to Cloudflare                                                                 |

## Invariants

- **Reads are `GET` only; writes go through the batched write client.** A tool handler never calls `fetch` against Zotero itself. Reads use the read client in `src/zotero.ts`; every mutation goes through that same module's write client, which owns batching (at most 50 objects per `POST`), concurrency (`ZOTERO_MAX_CONCURRENCY`) and version handling. Ad-hoc writes in a tool bypass all three, so there are none.
- **Every write is versioned.** A request that modifies an existing object sends `If-Unmodified-Since-Version`; omitting it is `428`, and a stale version is `412`. A `412` is retried by re-reading the object once and re-applying the change — bounded at one retry, never looped, and never resolved by dropping the header.
- **Permanent delete is never the default.** `DELETE /items/<key>` is unrecoverable: afterwards the item is absent from the library, from `?includeTrashed=1` and from `/items/trash`. Trash (`PATCH {"deleted": 1}`, reversible with `{"deleted": 0}`) is the normal removal, so `zotero_delete_item` and `zotero_delete_collection` require a `confirm` argument that must match the target exactly, and refusing a mismatch is a pass, not a bug.
- **A write is not done until it has been read back.** Success means a subsequent `GET` of the affected object shows the change, not that the write call returned `200`.
- **Writes can be switched off.** `ZOTERO_WRITE_ENABLED="false"` is a supported state, not a misconfiguration: the six read tools keep working and every write tool refuses. A deployment serving a shared group library belongs in that state.
- **Fail closed.** A missing `MCP_AUTH_TOKEN` returns `500`; it must never mean an unauthenticated server.
- **Stateless.** No `Mcp-Session-Id` is issued and no server-initiated stream is opened. `GET /mcp` is `405` by design.
- **Hand-rolled JSON-RPC.** No MCP SDK dependency. Protocol changes are made in `src/mcp.ts`; `scripts/verify.mjs` checks the protocol edges and `scripts/verify-write.mjs` checks the write surface claims.
- **Secrets stay out of the repo.** `.dev.vars` is gitignored; deployed values live in Worker secrets.

## Verifying a change

Three levels, cheapest first. `npm run check` runs on every change; the end-to-end level you run depends on what you touched.

| Level                | Command                | What it proves                                                                     | Needs                                                      |
| -------------------- | ---------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Unit and protocol    | `npm run check`        | types, lint, request path and tool shaping inside workerd, ~2s                     | nothing                                                    |
| Read-only end-to-end | `npm run verify`       | the real Zotero read integration, the tool catalogue and the protocol edges        | a running endpoint plus a real key                         |
| Write end-to-end     | `npm run verify:write` | create → read back → update → trash → restore → permanent delete on a live library | a running endpoint, a write-scoped key, a **user** library |

A green `check` says nothing about upstream behaviour; a green `verify` says nothing about writes; neither replaces the other. `verify:write` mutates real data, so it refuses to start unless it is told `--allow-write` **and** `--library user`, and it refuses outright when `wrangler.jsonc` declares a group library. Run it against a personal library only: a bad run in a shared group library damages records other people can see.

### Test-runtime notes

- `@cloudflare/vitest-plugin` replaced `@cloudflare/vitest-pool-workers`; it exports `cloudflareTest` as a Vite plugin, and the old `defineWorkersConfig` helper is gone.
- The plugin bundles its own workerd, which lags wrangler's, so `vitest.config.ts` pins `miniflare.compatibilityDate` to a date that runtime supports. Raising `wrangler.jsonc`'s compat date without checking that pin breaks the suite with a `compatibility date ... newest date supported` error.
- There is no `fetchMock` export in this version. Zotero is stubbed with `vi.stubGlobal('fetch', ...)`, which works inside workerd.
