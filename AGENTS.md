# zotero-mcp-worker

Remote MCP server for a Zotero library, on Cloudflare Workers.

## Before you change anything

- Workers APIs and limits move. Retrieve current docs; do not answer from memory. Start at https://developers.cloudflare.com/workers/ and https://modelcontextprotocol.io/specification/latest.
- Run `npx wrangler types` after editing bindings in `wrangler.jsonc`, so `worker-configuration.d.ts` matches reality. Secrets are declared in `src/env.d.ts` because generation order would otherwise decide whether they typecheck.

## Commands

| Command              | Purpose                                                                               |
| -------------------- | ------------------------------------------------------------------------------------- |
| `npm run dev`        | Local Worker on http://127.0.0.1:8787                                                 |
| `npm test`           | Vitest inside the real Workers runtime (workerd), ~1s                                 |
| `npm run lint`       | Biome lint + format check (`npm run lint:fix` applies fixes)                          |
| `npm run verify`     | End-to-end MCP checks against a live endpoint (needs `.dev.vars` or `MCP_AUTH_TOKEN`) |
| `npm run typecheck`  | `tsc --noEmit`                                                                        |
| `npm run check`      | typecheck + lint + tests                                                              |
| `npm run cf-typegen` | Regenerate `worker-configuration.d.ts`                                                |
| `npm run deploy`     | Publish to Cloudflare                                                                 |

## Invariants

- **Read-only.** Nothing may issue a Zotero request other than `GET`. If a write ever becomes a requirement, it is a different server with its own key and its own review.
- **Fail closed.** A missing `MCP_AUTH_TOKEN` returns `500`; it must never mean an unauthenticated server.
- **Stateless.** No `Mcp-Session-Id` is issued and no server-initiated stream is opened. `GET /mcp` is `405` by design.
- **Hand-rolled JSON-RPC.** No MCP SDK dependency. Protocol changes are made in `src/mcp.ts`, and `scripts/verify.mjs` is the check that they are correct.
- **Secrets stay out of the repo.** `.dev.vars` is gitignored; deployed values live in Worker secrets.

## Verifying a change

`npm run check` is the fast bar (types, lint, runtime tests in ~2s). `npm run verify` is the bar that proves the Zotero integration, and it needs a running endpoint plus real credentials. A green `check` does not cover upstream behaviour; a green `verify` does not cover the protocol edge cases as tightly as the unit suite. Run both before calling a change done.

### Test-runtime notes

- `@cloudflare/vitest-plugin` replaced `@cloudflare/vitest-pool-workers`; it exports `cloudflareTest` as a Vite plugin, and the old `defineWorkersConfig` helper is gone.
- The plugin bundles its own workerd, which lags wrangler's, so `vitest.config.ts` pins `miniflare.compatibilityDate` to a date that runtime supports. Raising `wrangler.jsonc`'s compat date without checking that pin breaks the suite with a `compatibility date ... newest date supported` error.
- There is no `fetchMock` export in this version. Zotero is stubbed with `vi.stubGlobal('fetch', ...)`, which works inside workerd.
