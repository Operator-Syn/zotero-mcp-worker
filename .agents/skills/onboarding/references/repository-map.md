# Repository map — Eisora (zotero-mcp-worker)

Task-oriented index. Each row names what governs the change, where it is implemented, and what proves it. Paths are repository-relative.

Authoritative instructions, in order of precedence when they disagree: the nearest `AGENTS.md` (binding rules) → the code and the owning workspace's `tests/` (current behaviour) → `README.md` (design narrative) → `docs/` (intent and reference, not status).

## Workspaces

| Path             | Package           | Manifest                      | Instructions               | Role                                                                             |
| ---------------- | ----------------- | ----------------------------- | -------------------------- | -------------------------------------------------------------------------------- |
| `apps/mcp`       | `@zmcp/mcp`       | `apps/mcp/package.json`       | `apps/mcp/AGENTS.md`       | The deployed Worker: 20 MCP tools, JSON-RPC, routing, PDF/R2 tools               |
| `apps/dashboard` | `@zmcp/dashboard` | `apps/dashboard/package.json` | `apps/dashboard/AGENTS.md` | Scaffold only; will own sessions, the Connect page, terms and usage              |
| `apps/landing`   | `@zmcp/landing`   | `apps/landing/package.json`   | `apps/landing/AGENTS.md`   | The public homepage (Eisora): TanStack Start on a Worker, strict TS, Tailwind v4 |
| `packages/core`  | `@zmcp/core`      | `packages/core/package.json`  | `packages/core/AGENTS.md`  | Request-time logic both Workers need: crypto, tenancy, reach, D1 migrations      |

Each workspace's `AGENTS.md` owns the rules its code enforces. The root `AGENTS.md` owns only the workspace map, the root commands and the single lockfile.

## Documentation and tests

Every workspace documents itself and tests itself; nothing is mixed.

| Workspace        | Docs                                                                                                                    | Tests                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `apps/mcp`       | `apps/mcp/docs/01-verify.md`, `apps/mcp/docs/02-verify-write.md`, `apps/mcp/docs/03-tenancy-mode.md`                    | `apps/mcp/tests/` — the Worker's behaviour                                                            |
| `packages/core`  | `packages/core/docs/01-schema-and-migrations.md`, `packages/core/docs/02-master-keyring.md`                             | `packages/core/tests/` — crypto, reach, the D1 repository                                             |
| `apps/dashboard` | `apps/dashboard/docs/README.md` — empty on purpose, says what will land there                                           | `apps/dashboard/tests/README.md` — no code, no tests                                                  |
| `apps/landing`   | `apps/landing/docs/README.md` → `apps/landing/docs/design/01-returned-draft.md`, `apps/landing/docs/deploy/01-ci-cd.md` | `apps/landing/tests/README.md` — the page's copy held to the Worker, and the deploy rules, five files |

A page belongs to the workspace that owns its subject, and a test sits beside the code it exercises. `docs/planning/` holds only material that spans all of them. A workspace with no code keeps a README saying why it is empty rather than a placeholder test that reports a pass for something that does not exist.

## Tasks

| Need                                                 | Start here                                                                                                                                                                                       | Follow with                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add or change a tool                                 | `apps/mcp/src/tools.ts` — `TOOLS` at the bottom holds the catalogue array; `READ_ONLY_HINTS`/`COPY_HINTS` carry the annotations                                                                  | `apps/mcp/AGENTS.md` invariants and the annotation rule; `apps/mcp/tests/tools-write.test.ts` for the catalogue assertions; `apps/mcp/scripts/verify.mjs` holds `EXPECTED_TOOLS`, which must gain the new name or the live check fails; `bun run check`, then `bun run verify`                |
| Change protocol or JSON-RPC behaviour                | `apps/mcp/src/mcp.ts` (`handleMcpPost`, `SERVER_INFO`, `methodNotAllowed`)                                                                                                                       | `apps/mcp/tests/mcp.test.ts` drives the real request path through `SELF.fetch`; `apps/mcp/AGENTS.md` "Hand-rolled JSON-RPC"; then mcpjam compatibility                                                                                                                                        |
| Change auth, headers or routing                      | `apps/mcp/src/index.ts` — `/health` and the `/mcp` branch, bearer comparison                                                                                                                     | `apps/mcp/AGENTS.md` "Fail closed" and "One canonical hostname"; `apps/mcp/tests/mcp.test.ts` auth and routing cases                                                                                                                                                                          |
| Change tenancy, the gate, or what a tenant can reach | `apps/mcp/src/principal.ts` (`authorizeTenantRequest`, the access it builds), `apps/mcp/src/zotero.ts` (`assertWriteAllowed`, `objectNamespace`), `packages/core/src/crypto.ts` and `tenants.ts` | `apps/mcp/docs/03-tenancy-mode.md` (precedence of the four refusals, both object-key shapes); `apps/mcp/tests/isolation/` — the cross-tenant leak cases driven through the real handler; `packages/core/docs/02-master-keyring.md`; `apps/mcp/tests/gate.test.ts` for the gate's own refusals |

| Change library resolution (which library a call touches) | `packages/core/src/reach.ts` (`resolveReach`) for tenant mode; `apps/mcp/src/zotero.ts` (`resolveTarget`, `libraryPrefix`, `LibraryTarget`) for the client | `apps/mcp/AGENTS.md` "The library is a routing argument, not a deployment constant"; `zotero_libraries` in `apps/mcp/src/tools.ts`; `packages/core/tests/reach.test.ts` and `apps/mcp/tests/scoped-client.test.ts` |
| Change what a write does, or its batching/versioning | `apps/mcp/src/zotero.ts` write client — batching, `ZOTERO_MAX_CONCURRENCY`, `If-Unmodified-Since-Version`, the one-retry `412` path | `apps/mcp/AGENTS.md` "Every write is versioned" and "Permanent delete is never the default"; `apps/mcp/tests/zotero-write.test.ts`; `bun run verify:write` (opt-in, one library, needs `--allow-write`) |
| Build or deploy the landing page | `.github/workflows/landing.yml` — `check` on every pull request, `deploy` on `main` only; `apps/landing/wrangler.jsonc` for the Worker name and custom domain | `apps/landing/docs/deploy/01-ci-cd.md` for the one-time Cloudflare and GitHub setup; `apps/landing/tests/deploy.test.ts` holds the no-binding rule, the product host and the pinned actions; `apps/landing/AGENTS.md`; the first deploy has not been run |
| Change credential crypto or its AAD binding | `packages/core/src/crypto.ts` | `packages/core/AGENTS.md` "The AAD is the tenant boundary"; `packages/core/tests/crypto.test.ts` |
| Change the tenancy schema or repository | `packages/core/migrations/0001_tenants.sql` (append-only) and `packages/core/src/tenants.ts` | `packages/core/AGENTS.md` "Prepared statements only"; `packages/core/tests/tenants.test.ts`; `bunx wrangler d1 migrations apply` only against a local database |
| Change the shared layer (`@zmcp/core`) | `packages/core/src/` — one module per subject; `packages/core/src/index.ts` is the only export surface, and `apps/mcp/src/zotero.ts:11` is the one place the app imports it | `packages/core/AGENTS.md` — no `env` reads, prepared statements, the AAD rule, append-only migrations; then the app suite, because the app consumes this source directly. `references/cross-workspace-flows.md` |
| Add a test for a change | `packages/core/tests/` for a shared module, `apps/mcp/tests/` for the Worker — beside the code it exercises, never in the other workspace | `packages/core/vitest.config.ts` and `apps/mcp/vitest.config.ts` decide which runner picks it up; a core test that touches the database relies on core's `d1Databases: ['DB']` and the binding declared in `packages/core/tests/vite-raw.d.ts`; `bun run check` runs both suites |
| Follow one request across the app/package boundary | `references/cross-workspace-flows.md` | Its traces name every hop and the check that fails when one hop is skipped; read it before assuming a change is confined to one workspace |
| Change how records are shaped for a model | `apps/mcp/src/shape.ts` (`firstCreator`, `yearOf`, the record interfaces) | `apps/mcp/tests/shape.test.ts`; `apps/mcp/AGENTS.md` output-shaping rule in the procedure |
| Change the PDF download or page rendering | `apps/mcp/src/render.ts` (`renderPdfPages`, `MAX_RENDER_PAGES`, `DEFAULT_RENDER_DPI`); the R2 `PDF_BUCKET` writes live in the two tools in `apps/mcp/src/tools.ts` | `apps/mcp/tests/pdf.test.ts` and `apps/mcp/tests/pdf-pages.test.ts` (stubs Zotero and the renderer as separate hosts); `README.md` section "Tools" |
| Change a binding or a secret | `apps/mcp/wrangler.jsonc` for bindings and `vars`; `apps/mcp/src/env.d.ts` for secret declarations | `bun run cf-typegen`, then confirm `apps/mcp/worker-configuration.d.ts` changed; `.dev.vars.example` for the local shape; `apps/mcp/AGENTS.md` "Before you change anything" |
| Add or repair an end-to-end check | `apps/mcp/scripts/verify.mjs` (read surface, protocol edges, tool catalogue count) or `apps/mcp/scripts/verify-write.mjs` (CRUDL round trip, refuses without `--allow-write`) | `apps/mcp/AGENTS.md` "Verifying a change" for which level answers which question |
| Run the checks before reporting work done | `AGENTS.md` at the root, then `apps/mcp/AGENTS.md` for what each level proves | `bun run check` (types + lint + workerd tests) → `bun run verify` (live read) → `bun run verify:write` (live write) |
| Deploy | `README.md` section "Deploy"; `apps/mcp/wrangler.jsonc` `routes` for the custom domain | `bun run typecheck && bun run deploy`; `apps/mcp/AGENTS.md` "One canonical hostname". Deploy is per app |
| Recover lost context | `git log --oneline -10`, then `.work/<task>/STATE.md` if this checkout has one | `README.md` sections "Why this exists" and "Layout"; the root `AGENTS.md` and the workspace's own |
| Find out what is planned, not built | `docs/planning/01-milestones.md` | Treat as intent only: the code has the single-tenant deployment and the tenant path behind `TENANCY_MODE`, and the plan describes phases that are not all built |
| Understand what an end-to-end script does | `apps/mcp/docs/01-verify.md`, `apps/mcp/docs/02-verify-write.md` | The read check never writes; the write check mutates a real library and refuses without `--allow-write` plus a named `--library` |
| Understand why a document looks stale | Compare it to `apps/mcp/src/` and `apps/mcp/tests/`; the code is the state | Report the discrepancy rather than following the document |

## Toolchain

bun, not npm: `bun run <script>`, `bunx <cli>`, and `bun.lock` is the only lockfile.

| Path                          | What it decides                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                | Workspaces and the root scripts that delegate per app; `packageManager: bun@…` pins what produced the lockfile                              |
| `bun.lock`                    | The dependency tree for every workspace. Committed; there is no `package-lock.json`                                                         |
| `tsconfig.base.json`          | The compiler options every workspace extends; each workspace supplies its own `include` and `types`                                         |
| `apps/mcp/tsconfig.json`      | Strict typecheck of the app, including `noUncheckedIndexedAccess`; `types` names the generated Worker typings                               |
| `packages/core/tsconfig.json` | Typecheck of the shared package: Workers types for `D1Database` and WebCrypto, plus the `Cloudflare.Env` augmentation its own tests declare |
| `biome.json`                  | Formatter and linter style for every workspace, single-rooted; excludes generated Worker typings                                            |

`apps/mcp/vitest.config.ts`, `packages/core/vitest.config.ts` and `apps/mcp/wrangler.jsonc` are listed under Checkpoints, where what they prove is the point.

## Entry points

| Path                           | Role                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `apps/mcp/src/index.ts`        | Worker entry: `/health`, bearer auth, the `/mcp` branch and the canonical-host redirect |
| `apps/mcp/src/mcp.ts`          | JSON-RPC 2.0 over stateless Streamable HTTP; dual-era protocol                          |
| `apps/mcp/src/tools.ts`        | The tool catalogue, argument validation and output shaping (12 read, 8 write)           |
| `apps/mcp/src/zotero.ts`       | Zotero Web API client: reads, library resolution, batched versioned writes              |
| `apps/mcp/src/render.ts`       | Client for the external PDF page renderer                                               |
| `apps/mcp/src/shape.ts`        | Record types and model-friendly formatting                                              |
| `apps/mcp/src/env.d.ts`        | Secret declarations, hand-written so typecheck does not depend on generation order      |
| `packages/core/src/crypto.ts`  | AES-GCM credential crypto with the tenant id as AAD                                     |
| `packages/core/src/tenants.ts` | Prepared D1 statements for accounts, tenants, credentials and usage                     |
| `packages/core/src/reach.ts`   | Pure selector → library resolution against a key's reachable set                        |
| `packages/core/src/index.ts`   | The package's only export surface; TypeScript source, no build step                     |

## Checkpoints

| Path                                                                                                                                                                             | What it proves                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/mcp/tests/mcp.test.ts`                                                                                                                                                     | Request path, auth, routing, dual-era protocol, error codes                                                                                                          |
| `apps/mcp/tests/tools-write.test.ts`                                                                                                                                             | Tool catalogue shape, annotations, argument validation                                                                                                               |
| `apps/mcp/tests/zotero-write.test.ts`                                                                                                                                            | Write client: batching, versions, `412` retry, refusals                                                                                                              |
| `apps/mcp/tests/scoped-client.test.ts`                                                                                                                                           | Tenant/single-tenant credential seam, metadata cache, no deployment fallback                                                                                         |
| `packages/core/tests/crypto.test.ts`, `packages/core/tests/reach.test.ts`, `packages/core/tests/tenants.test.ts`                                                                 | The shared layer: AAD binding, reach refusals, D1 repository                                                                                                         |
| `apps/mcp/tests/fulltext-window.test.ts`, `apps/mcp/tests/item-detail.test.ts`, `apps/mcp/tests/pdf.test.ts`, `apps/mcp/tests/pdf-pages.test.ts`, `apps/mcp/tests/shape.test.ts` | The corresponding read tools and formatting                                                                                                                          |
| `apps/mcp/scripts/verify.mjs`                                                                                                                                                    | Live read integration, the 20-tool catalogue and the protocol edges                                                                                                  |
| `apps/mcp/scripts/verify-write.mjs`                                                                                                                                              | Live CRUDL round trip; mutates a real library, opt-in                                                                                                                |
| `apps/mcp/scripts/verify-isolation.mjs`                                                                                                                                          | Live read-only foreign-library attempt; tenant deny text versus two controls; `--self-check` runs offline                                                            |
| `docs/planning/evidence/m1/m1-foreign-library.md`                                                                                                                                | The operator's record of that attempt, with the pending state stated honestly                                                                                        |
| `apps/mcp/vitest.config.ts`                                                                                                                                                      | Tests run in workerd with the Worker's own bindings; pins the test runtime's compat date; binds a test token so the suite needs no `.dev.vars`                       |
| `packages/core/vitest.config.ts`                                                                                                                                                 | Core's suite in workerd with `d1Databases: ['DB']`, because the schema tests run against a real local database; its own compat-date pin                              |
| `packages/core/tests/vite-raw.d.ts`                                                                                                                                              | The `*.sql?raw` declaration and the `Cloudflare.Env` binding core's tests rely on; it exists because an app's generated typings are not a dependency of this package |
| `apps/mcp/wrangler.jsonc`                                                                                                                                                        | Bindings, `vars`, secrets, the D1 migrations directory and the canonical route                                                                                       |

## Boundaries

- Read tools issue `GET` only. Every mutation goes through the batched write client in `apps/mcp/src/zotero.ts`; a tool never calls `fetch` against Zotero itself. Ad-hoc writes in a tool bypass batching, concurrency and version handling.
- `zotero_download_pdf` and `zotero_pdf_pages` store objects in R2. That is outside Zotero and changes nothing in the library, but it is a write to this server's environment, which is why their annotations say so.
- `RENDER_URL` and `RENDER_TOKEN` are the only non-Zotero upstream. A 4xx from the renderer is relayed; a dead connection or `504` is reported as rendering unavailable and never retried.
- `apps/mcp/worker-configuration.d.ts` is generated. Edit `apps/mcp/wrangler.jsonc` and regenerate from `apps/mcp`; never hand-edit it.
- `packages/core` never reads `env`; every function takes its keyring, database binding or reachable set as an argument. Its migrations are append-only once applied remotely.
- **The dependency runs one way: an app imports `@zmcp/core`, never the reverse.** There is no build step and no `dist`, so the app consumes the package's TypeScript source directly — a core edit is inside the app's bundle the moment it is saved, and the app's suite, not the package's, is what proves the seam still holds. A module in `packages/core` importing from an app would invert the graph and make `apps/dashboard`'s promised reuse impossible.
- **Each workspace owns its own `tests/` and `docs/`.** A test lives beside the code it exercises: `packages/core/tests` for a shared module, `apps/mcp/tests` for the Worker. Filing a shared-module test under `apps/mcp` makes core's suite look thinner than it is and strands it when the dashboard imports the same module.
- `apps/dashboard` owns no code yet and has no deploy config. A scaffold that pretends to work is worse than an empty one. `apps/landing` has code, its own `wrangler.jsonc` and deploy script, and is in the root `typecheck` and `test`.
- `.work/` is private to this checkout and gitignored. A fresh clone will not have it.
- Secrets live in Worker secrets and in a gitignored local file. Only the template is tracked, as `.dev.vars.example`.
