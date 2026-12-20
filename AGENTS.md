# Eisora (zotero-mcp-worker)

Eisora is the product; `zotero-mcp-worker` is this repository. A remote MCP server for Zotero libraries, on Cloudflare Workers, split into bun workspaces.

## Workspaces

| Path             | Package           | What it is                                                                     |
| ---------------- | ----------------- | ------------------------------------------------------------------------------ |
| `apps/mcp`       | `@zmcp/mcp`       | Today's Worker: the 20 MCP tools, JSON-RPC, routing, the deployment            |
| `apps/auth`      | `@zmcp/auth`      | The authorization server: Google sign-in, OAuth discovery, DCR, tokens         |
| `apps/dashboard` | `@zmcp/dashboard` | Scaffold only; the user-facing dashboard arrives with its first code           |
| `apps/landing`   | `@zmcp/landing`   | The public landing page, built and deployed by `.github/workflows/landing.yml` |
| `packages/core`  | `@zmcp/core`      | Request-time logic both Workers need: crypto, tenancy, reach, D1 migrations    |

`apps/render` is the one app that is neither a bun workspace nor a Worker: a Python service in a container that renders PDF pages to PNG, because Workers cannot run poppler. It carries its own [`AGENTS.md`](apps/render/AGENTS.md) like every other app, has no `package.json`, is not covered by `bun run check`'s scripts beyond the map and link checks, and is deployed to a host by hand rather than published from CI — see [`apps/render/README.md`](apps/render/README.md).

Every workspace carries its own `AGENTS.md`, and that file owns the rules its code enforces. This root file owns only what is true of all of them. A rule lives in exactly one file — the workspace that enforces it — so it cannot drift into two disagreeing copies.

**Every workspace also carries its own `tests/` and `docs/`, and they are not mixed.** A test lives beside the code it exercises, not in a central folder: a test for a `@zmcp/core` module belongs in `packages/core/tests`, even when the only thing calling that module today is the Worker. The same goes for documentation — `apps/mcp/docs` describes the Worker, `packages/core/docs` describes the schema and the shared modules, and a page belongs to whichever workspace owns the subject. The root `docs/planning/` holds only material that spans all of them, such as the milestone plan. A workspace with no code yet keeps empty `docs/` and `tests/` folders with a README saying so, rather than a placeholder that reports a pass for something that does not exist.

## Before you change anything

- Workers APIs and limits move. Retrieve current docs; do not answer from memory. Start at https://developers.cloudflare.com/workers/ and https://modelcontextprotocol.io/specification/latest.
- **This project is bun, not npm.** Dependencies, scripts and one-off CLIs go through `bun install`, `bun run <script>` and `bunx <cli>`. `packageManager` pins the version the lockfile was produced with. Bun is a machine-level tool like node, not something this project carries.
- **One lockfile.** `bun.lock` at the root is the only lockfile. Run `bun install` from the repository root, never from a workspace, and commit the root lockfile when dependencies move.
- **A session that will write takes its own worktree; the primary checkout is the merge target.** `git worktree add ../<repo>.wt/<task> -b <task> origin/main`, install, prove the gate green there, then work in it. The reason is mechanical rather than tidy: every delegated dispatch requires the primary tree to be clean and refuses on any dirty path the dispatching task does not own — and claiming another task's paths is forbidden — so an edit sitting in the primary blocks every other task in the repository, and the only sanctioned unblock is committing work nobody asked you to commit. Reads belong in the primary; anything that writes takes a worktree, because `main` is protected and a commit made there cannot be pushed (see the next rule).
- **`main` is protected: a pull request is the only way in, and a merge is a deploy.** A direct push is refused for everyone, administrators included, as are force-push and deletion; the required status check is `repository` (`.github/workflows/check.yml`), and the branch must be up to date with `main` before it can merge. Do not reach for `--no-verify`; the rule is enforced on GitHub, not in a hook. The path for every change, including a one-line fix: `git worktree add ../<repo>.wt/<task> -b <task> origin/main`, `bun install`, `bun run check` green **before** you edit, work and commit, `git push -u origin <task>`, `gh pr create --base main --head <task>` with `Closes #<n>` in the body, then `gh pr merge <n> --merge` once the check passes. If `main` moves while the check runs, merge `origin/main` into the branch, re-run the gate, push, and wait for the check on the new head. Never `git checkout` or `git switch` in the primary checkout: it stays on `main`, the merge target, and other sessions read it. The record is issues, not prose: open an issue first, add it to the project board (`gh project item-add`), and let `.github/workflows/board.yml` move the card from the pull request's `Closes #<n>`; it moves only cards for issues already on the board.
- **This repository is public.** Its whole history is world-readable, so a secret that was ever committed is compromised: rotate it, because deleting the file does not unpublish it. `.work/` holds session claims and is never committed.
- **This checkout is shared; claim what you touch before you write.** More than one session works in this repository at a time, and `.work/<task>/STATE.md` is the claim: a path/owner table naming every file a piece of work will touch. Create `.work/<task>/STATE.md` for your task before the first edit, listing the paths you will change and the ones you must leave alone, and read the other tasks' claims before you touch anything they own. A dirty path nobody claimed is how one session's edits get swept into another session's commit; a shared file (`bun.lock`, `biome.json`, root `package.json`) claimed by nobody is how two sessions corrupt each other's install. Claiming lets two sessions coexist in one tree; it does not let either of them dispatch — that is the worktree rule above.
- **A move updates the onboarding skill in the same commit.** `.agents/skills/onboarding/references/repository-map.md` indexes this checkout, so a file added, renamed, moved between workspaces, or retired — and any change to _which file owns a rule_ — updates the map before the commit lands. `bun run check` runs the map checker, so a stale path fails the gate; it cannot see a stale claim, which is why the rule is here and not only in the skill.
- **Secrets stay out of the repo.** `.dev.vars` is gitignored; deployed values live in Worker secrets. Only `.dev.vars.example` is tracked, and it is a template, not a place for values.
- **Tests run locally; the deployment is production.** Every test runs inside workerd or against `bun run dev`. The deployed Worker, the remote D1 database and any migration applied to it are production: no test, verification script or migration command targets them unless the task is explicitly a production operation.
- **Deploy is per app.** Each app owns its `wrangler.jsonc`, generated types and deploy script; the root `deploy` delegates to `apps/mcp` today. A workspace with no deploy config does not get deployed. Every deployed app is published from CI when a change to it reaches `main`: `mcp.yml` (the MCP Worker), `auth.yml` (the authorization server), `dashboard.yml` and `landing.yml` each run their workspace's checks, publish only if those pass, and then smoke-test the live host. A workflow runs only when a path it watches changed, and a workspace's own documentation sits inside those paths: a merge that edits only `apps/mcp/AGENTS.md` still redeploys the MCP Worker, unchanged. That is harmless and expected; only a merge touching nothing any workflow watches, such as the root `README.md` or `docs/`, deploys nothing. Do not publish by hand. The one production step outside CI is a D1 migration, which no workflow runs; its command and the trap in it are in `packages/core/docs/01-schema-and-migrations.md`.

**The renderer is the exception to that rule, and it is a deliberate one.** `apps/render` is not deployed by any workflow: it is an image built and run on a host where poppler is allowed to exist, so a merge that touches it publishes nothing and the host is updated by hand (`apps/render/README.md` carries the commands, and the image tag is the version). That is the only app whose code and deployment live apart, which is the price of it not being a Worker.

## Commands

Run from the repository root.

| Command                         | Purpose                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `bun install`                   | Install every workspace from the single root lockfile                                                                                     |
| `bun run dev`                   | Local MCP Worker on http://127.0.0.1:8787                                                                                                 |
| `bun run --cwd apps/auth dev`   | Local authorization server on http://127.0.0.1:8788                                                                                       |
| `bun run test`                  | Vitest inside the real Workers runtime (workerd), ~1s                                                                                     |
| `bun run lint`                  | Biome lint + format check across every workspace (`bun run lint:fix` applies fixes)                                                       |
| `bun run typecheck`             | `tsc --noEmit` for every workspace                                                                                                        |
| `bun run check`                 | typecheck + lint + tests + the onboarding map, migration and link checks                                                                  |
| `bun run verify`                | End-to-end MCP checks against a live endpoint (a local `TENANCY_MODE=off` run: the production host no longer accepts the shared token)    |
| `bun run verify:write`          | Create/update/trash/restore/delete round trip; opt-in, one library at a time                                                              |
| `bun run deploy`                | Publish the MCP Worker to Cloudflare; CI runs this on `main`, so do not run it by hand                                                    |
| `bun run scripts/backup-d1.mjs` | Back up the production D1 database to a verified dump plus a Time Travel bookmark (nightly in CI); see `packages/core/docs/13-backups.md` |

The rules that make those checks meaningful are in the workspace that enforces them: `apps/mcp/AGENTS.md` for the Worker contract, `apps/auth/AGENTS.md` for the authorization server and its separation from Zotero, `packages/core/AGENTS.md` for the shared layer.

## Verifying a change

Three levels, cheapest first. `bun run check` runs on every change and already includes the four structural checks, so a moved path, a repeated migration prefix, a broken link or a stale merge conflict fails the same gate as a failing test; the end-to-end level you run depends on what you touched.

| Level                | Command                    | What it proves                                                                                                      | Needs                                                   |
| -------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Unit and protocol    | `bun run check`            | types, lint, request path and tool shaping inside workerd, plus the onboarding map, links and conflict markers, ~3s | nothing                                                 |
| Repository structure | `bun run check:map`        | every path the onboarding map indexes exists, and every required document or playbook is indexed and reachable      | nothing                                                 |
| Migrations           | `bun run check:migrations` | every migration is named `NNNN_name.sql`, no two share a prefix, and each is built by at least one suite's schema   | nothing                                                 |
| Documentation links  | `bun run check:links`      | no relative link in the tracked documentation points at a file that is not there                                    | nothing                                                 |
| Conflict markers     | `bun run check:markers`    | no tracked text file still carries `<<<<<<<`, `=======` or `>>>>>>>` from an unfinished merge                       | nothing                                                 |
| Read-only end-to-end | `bun run verify`           | the real Zotero read integration, the 20-tool catalogue and the protocol edges                                      | a running endpoint plus a real key                      |
| Write end-to-end     | `bun run verify:write`     | create → read back → update → trash → restore → permanent delete on a live library                                  | a running endpoint, a write-scoped key, a named library |

Every check script lives in the repository's own onboarding skill, so a fresh clone has them. Each exits non-zero on a problem: run it directly rather than through a pipe, because a pipe reports the last command's status and a missing script then reads as a pass.

A green `check` says nothing about upstream behaviour; a green `verify` says nothing about writes; neither replaces the other. The write check mutates real data, so it refuses to start unless it is told `--allow-write` and which library it is writing to; see `apps/mcp/AGENTS.md`.
