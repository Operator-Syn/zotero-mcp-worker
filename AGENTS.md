# zotero-mcp-worker

Remote MCP server for Zotero libraries, on Cloudflare Workers, split into bun workspaces.

## Workspaces

| Path             | Package           | What it is                                                                  |
| ---------------- | ----------------- | --------------------------------------------------------------------------- |
| `apps/mcp`       | `@zmcp/mcp`       | Today's Worker: the 20 MCP tools, JSON-RPC, routing, the deployment         |
| `apps/dashboard` | `@zmcp/dashboard` | Scaffold only; the user-facing dashboard arrives with its first code        |
| `apps/landing`   | `@zmcp/landing`   | Scaffold only; the public landing page arrives with its first code          |
| `packages/core`  | `@zmcp/core`      | Request-time logic both Workers need: crypto, tenancy, reach, D1 migrations |

Every workspace carries its own `AGENTS.md`, and that file owns the rules its code enforces. This root file owns only what is true of all of them. A rule lives in exactly one file — the workspace that enforces it — so it cannot drift into two disagreeing copies.

## Before you change anything

- Workers APIs and limits move. Retrieve current docs; do not answer from memory. Start at https://developers.cloudflare.com/workers/ and https://modelcontextprotocol.io/specification/latest.
- **This project is bun, not npm.** Dependencies, scripts and one-off CLIs go through `bun install`, `bun run <script>` and `bunx <cli>`. `packageManager` pins the version the lockfile was produced with. Bun is a machine-level tool like node, not something this project carries.
- **One lockfile.** `bun.lock` at the root is the only lockfile. Run `bun install` from the repository root, never from a workspace, and commit the root lockfile when dependencies move.
- **Secrets stay out of the repo.** `.dev.vars` is gitignored; deployed values live in Worker secrets. Only `.dev.vars.example` is tracked, and it is a template, not a place for values.
- **Tests run locally; the deployment is production.** Every test runs inside workerd or against `bun run dev`. The deployed Worker, the remote D1 database and any migration applied to it are production: no test, verification script or migration command targets them unless the task is explicitly a production operation.
- **Deploy is per app.** Each app owns its `wrangler.jsonc`, generated types and deploy script; the root `deploy` delegates to `apps/mcp` today. A workspace with no deploy config does not get deployed.

## Commands

Run from the repository root.

| Command                | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `bun install`          | Install every workspace from the single root lockfile                                 |
| `bun run dev`          | Local MCP Worker on http://127.0.0.1:8787                                             |
| `bun run test`         | Vitest inside the real Workers runtime (workerd), ~1s                                 |
| `bun run lint`         | Biome lint + format check across every workspace (`bun run lint:fix` applies fixes)   |
| `bun run typecheck`    | `tsc --noEmit` for the MCP Worker                                                     |
| `bun run check`        | typecheck + lint + tests                                                              |
| `bun run verify`       | End-to-end MCP checks against a live endpoint (needs `.dev.vars` or `MCP_AUTH_TOKEN`) |
| `bun run verify:write` | Create/update/trash/restore/delete round trip; opt-in, one library at a time          |
| `bun run deploy`       | Publish the MCP Worker to Cloudflare                                                  |

The rules that make those checks meaningful are in the workspace that enforces them: `apps/mcp/AGENTS.md` for the Worker contract, `packages/core/AGENTS.md` for the shared layer.

## Verifying a change

Three levels, cheapest first. `bun run check` runs on every change; the end-to-end level you run depends on what you touched.

| Level                | Command                | What it proves                                                                     | Needs                                                   |
| -------------------- | ---------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Unit and protocol    | `bun run check`        | types, lint, request path and tool shaping inside workerd, ~2s                     | nothing                                                 |
| Read-only end-to-end | `bun run verify`       | the real Zotero read integration, the 20-tool catalogue and the protocol edges     | a running endpoint plus a real key                      |
| Write end-to-end     | `bun run verify:write` | create → read back → update → trash → restore → permanent delete on a live library | a running endpoint, a write-scoped key, a named library |

A green `check` says nothing about upstream behaviour; a green `verify` says nothing about writes; neither replaces the other. The write check mutates real data, so it refuses to start unless it is told `--allow-write` and which library it is writing to; see `apps/mcp/AGENTS.md`.
