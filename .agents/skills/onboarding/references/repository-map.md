# Repository map — zotero-mcp-worker

Task-oriented index. Each row names what governs the change, where it is implemented, and what proves it. Paths are repository-relative.

Authoritative instructions, in order of precedence when they disagree: `AGENTS.md` (binding rules) → the code and `tests/` (current behaviour) → `README.md` (design narrative) → `docs/` (intent and reference, not status).

## Tasks

| Need                                                     | Start here                                                                                                                                                  | Follow with                                                                                                                                                                                                                                                                |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add or change a tool                                     | `src/tools.ts` — `TOOLS` at the bottom holds the catalogue array; `READ_ONLY_HINTS`/`COPY_HINTS` carry the annotations                                      | `AGENTS.md` rule 10 of the invariants section and its annotation rule; `tests/tools-write.test.ts` for the catalogue assertions; `scripts/verify.mjs` holds `EXPECTED_TOOLS`, which must gain the new name or the live check fails; `bun run check`, then `bun run verify` |
| Change protocol or JSON-RPC behaviour                    | `src/mcp.ts` (`handleMcpPost`, `SERVER_INFO`, `methodNotAllowed`)                                                                                           | `tests/mcp.test.ts` drives the real request path through `SELF.fetch`; `AGENTS.md` "Hand-rolled JSON-RPC"; then mcpjam compatibility                                                                                                                                       |
| Change auth, headers or routing                          | `src/index.ts` — `/health` and the `/mcp` branch, bearer comparison                                                                                         | `AGENTS.md` "Fail closed" and "One canonical hostname"; `tests/mcp.test.ts` auth and routing cases                                                                                                                                                                         |
| Change library resolution (which library a call touches) | `src/zotero.ts` (`resolveLibrary`, `libraryPrefix`, `LibraryTarget`)                                                                                        | `AGENTS.md` "The library is a routing argument, not a deployment constant"; `zotero_libraries` in `src/tools.ts`; `tests/zotero-write.test.ts`                                                                                                                             |
| Change what a write does, or its batching/versioning     | `src/zotero.ts` write client — batching, `ZOTERO_MAX_CONCURRENCY`, `If-Unmodified-Since-Version`, the one-retry `412` path                                  | `AGENTS.md` "Every write is versioned" and "Permanent delete is never the default"; `tests/zotero-write.test.ts`; `bun run verify:write` (opt-in, one library, needs `--allow-write`)                                                                                      |
| Change how records are shaped for a model                | `src/shape.ts` (`firstCreator`, `yearOf`, the record interfaces)                                                                                            | `tests/shape.test.ts`; `AGENTS.md` output-shaping rule in the procedure                                                                                                                                                                                                    |
| Change the PDF download or page rendering                | `src/render.ts` (`renderPdfPages`, `MAX_RENDER_PAGES`, `DEFAULT_RENDER_DPI`); the R2 `PDF_BUCKET` writes live in the two tools in `src/tools.ts`            | `tests/pdf.test.ts` and `tests/pdf-pages.test.ts` (stubs Zotero and the renderer as separate hosts); `README.md` section "Tools"                                                                                                                                           |
| Change a binding or a secret                             | `wrangler.jsonc` for bindings and `vars`; `src/env.d.ts` for secret declarations                                                                            | `bunx wrangler types`, then confirm `worker-configuration.d.ts` changed; `.dev.vars.example` for the local shape; `AGENTS.md` "Before you change anything"                                                                                                                 |
| Add or repair an end-to-end check                        | `scripts/verify.mjs` (read surface, protocol edges, tool catalogue count) or `scripts/verify-write.mjs` (CRUDL round trip, refuses without `--allow-write`) | `AGENTS.md` "Verifying a change" for which level answers which question                                                                                                                                                                                                    |
| Run the checks before reporting work done                | `AGENTS.md` section "Verifying a change"                                                                                                                    | `bun run check` (types + lint + workerd tests) → `bun run verify` (live read) → `bun run verify:write` (live write)                                                                                                                                                        |
| Deploy                                                   | `README.md` section "Deploy"; `wrangler.jsonc` `routes` for the custom domain                                                                               | `bun run typecheck && bun run deploy`; `AGENTS.md` "One canonical hostname"                                                                                                                                                                                                |
| Recover lost context                                     | `git log --oneline -10`, then `.work/<task>/STATE.md` if this checkout has one                                                                              | `README.md` sections "Why this exists" and "Layout"; `AGENTS.md`                                                                                                                                                                                                           |
| Find out what is planned, not built                      | `docs/planning/01-milestones.md`                                                                                                                            | Treat as intent only: the code is single-tenant and the plan describes a multi-tenant service                                                                                                                                                                              |
| Understand what an end-to-end script does                | `docs/scripts/01-verify.md`, `docs/scripts/02-verify-write.md`                                                                                              | The read check never writes; the write check mutates a real library and refuses without `--allow-write` plus a named `--library`                                                                                                                                           |
| Understand why a document looks stale                    | Compare it to `src/` and `tests/`; the code is the state                                                                                                    | Report the discrepancy rather than following the document                                                                                                                                                                                                                  |

## Toolchain

bun, not npm: `bun run <script>`, `bunx <cli>`, and `bun.lock` is the only lockfile.

| Path            | What it decides                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `package.json`  | The scripts — `check` is the one that matters — and `packageManager: bun@…`, which pins what produced the lockfile |
| `bun.lock`      | The dependency tree. Committed; there is no `package-lock.json`                                                    |
| `tsconfig.json` | Strict typecheck, including `noUncheckedIndexedAccess`; `types` names the generated Worker typings                 |
| `biome.json`    | Formatter and linter style in one binary; excludes `worker-configuration.d.ts` from linting                        |

`vitest.config.ts` and `wrangler.jsonc` are listed under Checkpoints, where what they prove is the point.

## Entry points

| Path            | Role                                                                                    |
| --------------- | --------------------------------------------------------------------------------------- |
| `src/index.ts`  | Worker entry: `/health`, bearer auth, the `/mcp` branch and the canonical-host redirect |
| `src/mcp.ts`    | JSON-RPC 2.0 over stateless Streamable HTTP; dual-era protocol                          |
| `src/tools.ts`  | The tool catalogue, argument validation and output shaping (12 read, 8 write)           |
| `src/zotero.ts` | Zotero Web API client: reads, library resolution, batched versioned writes              |
| `src/render.ts` | Client for the external PDF page renderer                                               |
| `src/shape.ts`  | Record types and model-friendly formatting                                              |
| `src/env.d.ts`  | Secret declarations, hand-written so typecheck does not depend on generation order      |

## Checkpoints

| Path                                                                                                                                | What it proves                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `tests/mcp.test.ts`                                                                                                                 | Request path, auth, routing, dual-era protocol, error codes                              |
| `tests/tools-write.test.ts`                                                                                                         | Tool catalogue shape, annotations, argument validation                                   |
| `tests/zotero-write.test.ts`                                                                                                        | Write client: batching, versions, `412` retry, refusals                                  |
| `tests/fulltext-window.test.ts`, `tests/item-detail.test.ts`, `tests/pdf.test.ts`, `tests/pdf-pages.test.ts`, `tests/shape.test.ts` | The corresponding read tools and formatting                                              |
| `scripts/verify.mjs`                                                                                                                | Live read integration, the 20-tool catalogue and the protocol edges                      |
| `scripts/verify-write.mjs`                                                                                                          | Live CRUDL round trip; mutates a real library, opt-in                                    |
| `vitest.config.ts`                                                                                                                  | Tests run in workerd with the Worker's own bindings; pins the test runtime's compat date |
| `wrangler.jsonc`                                                                                                                    | Bindings, `vars`, secrets, and the canonical route                                       |

## Boundaries

- Read tools issue `GET` only. Every mutation goes through the batched write client in `src/zotero.ts`; a tool never calls `fetch` against Zotero itself. Ad-hoc writes in a tool bypass batching, concurrency and version handling.
- `zotero_download_pdf` and `zotero_pdf_pages` store objects in R2. That is outside Zotero and changes nothing in the library, but it is a write to this server's environment, which is why their annotations say so.
- `RENDER_URL` and `RENDER_TOKEN` are the only non-Zotero upstream. A 4xx from the renderer is relayed; a dead connection or `504` is reported as rendering unavailable and never retried.
- `worker-configuration.d.ts` is generated. Edit `wrangler.jsonc` and regenerate; never hand-edit it.
- `.work/` is private to this checkout and gitignored. A fresh clone will not have it.
- Secrets live in Worker secrets and in a gitignored local file. Only the template is tracked, as `.dev.vars.example`.
