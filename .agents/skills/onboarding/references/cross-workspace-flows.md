# Cross-workspace flows

The map routes a task to a file; this page covers the changes that leave one workspace and land in another. Two traces and one seam. Every path here was read from the checkout at `c8cb56a`.

The rule the whole page rests on: **`apps/mcp` imports `@zmcp/core`; `packages/core` never imports an app.** There is no build step and no `dist`, so the app consumes the package's TypeScript source directly. A core edit is in the app's bundle the moment it is saved, and the app's suite — not core's — is what proves the seam still held.

## The seam, as it exists today

| Fact                                        | Where                                                                                                                                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The app's only import of the shared package | `apps/mcp/src/zotero.ts:11` — `import { type ReachAccess, type ReachGroup, resolveReach } from '@zmcp/core'`                                                                            |
| The package's export surface                | `packages/core/src/index.ts` — `export * from './crypto'`, `'./reach'`, `'./tenants'`                                                                                                   |
| Where an access enters the request path     | `apps/mcp/src/mcp.ts:191` — `access ?? singleTenantAccess(env)`: a handler is handed an access when one exists, and falls back to the single-tenant credential from configuration today |
| Bearer auth, unchanged since the start      | `apps/mcp/src/index.ts` — `MCP_AUTH_TOKEN`, the shared operator token: retired in production (`TENANCY_MODE=on`), read only by the local `off` mode                                     |
| Who runs first                              | Root `bun run check` runs core's typecheck and suite, then the app's, because the app follows those imports                                                                             |

`crypto` and `tenants` are exported and fully tested in `packages/core/tests`, but no app code calls them yet: the Worker's credential path still reads the single-tenant key. That is the state of the seam, not a defect — the tenant gate is what makes them used.

## Trace 1 — a tool call has to decide which library it reads

**Owner:** `apps/mcp` for the resolution and the tool, `packages/core` for the reachable set. A change that only edits one of them is incomplete.

Hops, in order:

1. `apps/mcp/src/index.ts` — bearer auth and the `/mcp` branch.
2. `apps/mcp/src/mcp.ts` — `handleMcpPost`, method dispatch.
3. `apps/mcp/src/tools.ts` — the handler, and the `library` argument it validates.
4. `apps/mcp/src/zotero.ts` — `resolveTarget` turns that argument into a `LibraryTarget`; `libraryPrefix` builds the `/users/<id>` or `/groups/<id>` path.
5. `packages/core/src/reach.ts` — `resolveReach` maps a selector onto the key's reachable set. It is handed the set; it never fetches it.
6. Back in `zotero.ts` — the `GET` to Zotero with that prefix.

**What must change together.** A new selector keyword is validated in `tools.ts` and resolved in `zotero.ts`, and any change to what "reachable" means is `reach.ts` plus the app's use of it. If the change adds or renames a tool, `apps/mcp/scripts/verify.mjs` holds `EXPECTED_TOOLS` and will fail the live check until it is updated — the suite will not tell you, because the suite does not read that list.

**What must not change.** `resolveReach` must not gain a deployment default. `packages/core/AGENTS.md` says the reachable set is a required argument precisely so a deployment default has no path into the resolver; adding one there reintroduces the routing bug at the layer both Workers share.

**Verification.**

| Check                                  | Proves                                                                            | Does not prove                           |
| -------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------- |
| `packages/core/tests/reach.test.ts`    | Selector → target against a supplied set, including refusals                      | Anything about the Worker's request path |
| `apps/mcp/tests/scoped-client.test.ts` | The credential seam, the metadata cache, and that no deployment fallback leaks in | The live `/keys/current` shape           |
| `bun run check`                        | Both suites, both typechecks, lint                                                | Zotero's real response                   |
| `bun run verify`                       | The live read integration and the tool catalogue                                  | Writes                                   |

**Likely wrong turns.**

- Editing `packages/core/src/reach.ts` and stopping there. The app's `resolveTarget` is what most library bugs actually come from, and core's green suite says nothing about it.
- Deciding the shape of the reachable set inside `reach.ts` against a hand-written object. `tenantReach` in `apps/mcp/src/zotero.ts` exists so the reach comes from the one cached metadata fetch; a second fetch can disagree with `zotero_libraries` inside the same cache window.
- Reading a green `bun run check` as "routing works". Zotero is stubbed with `vi.stubGlobal('fetch', ...)`; the stub returns what the test told it to.

## Trace 2 — the tenancy schema needs a column

**Owner:** `packages/core` entirely. No app file changes for a schema addition, unless the new column changes a decision the app makes.

Hops:

1. `packages/core/migrations/0002_<name>.sql` — a new numbered file. `0001_tenants.sql` is history: never edit it, even though the placeholder `database_id` in `apps/mcp/wrangler.jsonc` means nothing has applied it remotely yet.
2. `packages/core/src/tenants.ts` — the SQL statement constant, its `bind()` order, and the row mapping. Statements are constants with `?` placeholders; `SQL` is exported so the injection test can read exactly what is sent.
3. `packages/core/tests/tenants.test.ts` — reads the migration as text (`?raw`), applies it to a real D1 database, and asserts the behaviour. The database binding comes from `packages/core/vitest.config.ts` (`d1Databases: ['DB']`) and the `Cloudflare.Env` augmentation in `packages/core/tests/vite-raw.d.ts`.
4. `bun run check` at the root.

**What must change together.** Migration, statement, row mapping and test. A migration with no statement change is dead weight; a statement change with no migration passes locally against a database that already has the column and fails on a fresh one.

**Verification.** `packages/core/tests/tenants.test.ts` applies the schema itself, so it proves the migration and the statement agree. Nothing here proves a deployed database matches — there is none, and `packages/core/AGENTS.md` forbids pointing a test or a migration command at a remote one.

**Likely wrong turns.**

- Editing `0001_tenants.sql` because "it has not been applied anywhere". The first remote apply makes it permanent; treat it as permanent now, or the file and a fresh database disagree forever with nothing in the code to show it.
- Adding the test to `apps/mcp/tests`. It will not see core's D1 binding, and it moves a shared-module test away from the module that owns the schema.
- Interpolating a value into a statement because it is "just a column name". Prepared statements only; the injection test exists to catch exactly that.

## When the boundary is the question

If you cannot tell which workspace a change belongs to, it is almost always decided by **who consumes it**: a function only the Worker calls but the dashboard will need is `packages/core`; a rule about HTTP, auth, tools or deployment is `apps/mcp`. `apps/dashboard/AGENTS.md` states the contract the dashboard holds — it binds no database, keyring or secret and imports nothing from `@zmcp/core`; it calls `apps/auth` and `apps/mcp` over HTTPS, and the one rule it shares with them (which origin may call Connect) lives in `packages/core/src/dashboard.ts`, with a test in the dashboard keeping its own origins in step.
