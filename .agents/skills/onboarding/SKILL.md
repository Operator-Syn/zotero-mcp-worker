---

name: zotero-mcp-worker-onboarding
description: "Use when entering or resuming the Eisora (zotero-mcp Worker) repo: task → owner, contract, check."
version: 0.3.0
author: Hermes
metadata:
hermes:
tags: [Onboarding, Workers, MCP, Zotero]
---

# Onboarding: Eisora (zotero-mcp-worker)

A read-only way into this repository: what it serves, where each kind of task lives, and which instructions govern it. It orients an agent recovering lost context or starting substantial work; it does not implement anything itself. Everything here is verifiable from the checkout with `read_file`, `search_files` and `git` — no install and no network.

## When to Use

- A new session in `/home/yashindo/Git/Github/zotero-mcp-worker` with no carried context.
- "Where does X live", "how do I add a tool", "why does this test fail".
- Before a substantial implementation or a code review in this repo.
- When a document here disagrees with the code and you need to know which is authoritative.

## Scope check, before anything else

Confirm the working directory is this project and not a sibling checkout:

```
read_file package.json   → "name": "zotero-mcp-worker"
```

If the name differs, stop: this skill's map is project-specific. A different name means a different project with its own instructions.

## How to Run

```
terminal   git status --short --branch  and  git log --oneline -5  and  git worktree list
read_file  AGENTS.md                        the shared rules, workspace map and root commands
read_file  references/repository-map.md     your task's row: governing rule, implementation, check
read_file  <workspace>/AGENTS.md            the workspace that owns the change — its invariants are binding
read_file  README.md                        the design narrative, by section
```

Nine workspaces own instructions, tests and docs; the root owns only the shared rules:

| Workspace           | Package / runtime                                                                                                                   | Own instructions              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `apps/mcp`          | `@zmcp/mcp` Worker: 20 MCP tools, Connect routes, Ko-fi/PayPal/email, cron                                                          | `apps/mcp/AGENTS.md`          |
| `apps/auth`         | `@zmcp/auth` Worker: Google sign-in, OAuth 2.1, consent, Connect sessions                                                           | `apps/auth/AGENTS.md`         |
| `apps/dashboard`    | `@zmcp/dashboard` Worker: TanStack Start dashboard                                                                                  | `apps/dashboard/AGENTS.md`    |
| `apps/landing`      | `@zmcp/landing` Worker: public homepage, terms, privacy                                                                             | `apps/landing/AGENTS.md`      |
| `packages/core`     | `@zmcp/core` shared schema, crypto, tenancy, mail, money                                                                            | `packages/core/AGENTS.md`     |
| `packages/mcp-core` | `@zmcp/mcp-core` the MCP core: protocol, 20 tools, Zotero client, renderer client, reach, retention; no hosted code                 | `packages/mcp-core/AGENTS.md` |
| `apps/selfhost`     | `@zmcp/selfhost` single-user MCP server on Bun: one bearer token, one Zotero key, directory object store; imports only the MCP core | `apps/selfhost/AGENTS.md`     |
| `apps/render`       | Python container: PDF pages to PNG; not a bun workspace, not CI-deployed                                                            | `apps/render/AGENTS.md`       |
| `apps/n8n`          | Docker Compose n8n stack: Ko-fi webhook intake, forwarder and claim email; not a bun workspace, not CI-deployed                     | `apps/n8n/AGENTS.md`          |

`apps/mcp` and `apps/auth` import `@zmcp/core`, and `apps/mcp` and `@zmcp/core` import `@zmcp/mcp-core`, which imports no workspace at all (a test holds that); `apps/selfhost` imports `@zmcp/mcp-core` and nothing else of the repository (a test holds that too); `apps/dashboard` and `apps/landing` import nothing from it, bind no secrets and copy only the constants they display, held by tests. `packages/core` never imports an app. `apps/auth` never reads a Zotero key; `apps/mcp` never reads Google credentials. Reading only the root file leaves you without the invariants your change has to keep.

Two playbooks carry what the map cannot: `references/cross-workspace-flows.md` when a change crosses the MCP request gate, the auth server, the dashboard, the n8n/Ko-fi/email path or account deletion; `references/recovering-interrupted-work.md` when you are resuming someone's half-finished run.

## Two depths

A question about where something lives, or a small edit whose owner is obvious, ends after the map row plus one read of the file it names — and the row's check if you changed something. Substantial implementation, review, or interrupted-work recovery goes through all eight steps below. Steps 4 to 6 are the ones an agent skips when it is in a hurry, and they are the ones that catch a wrong assumption before it becomes a diff.

## Procedure

1. **Read the live checkout before trusting any document.** `git status --short --branch`, `git log --oneline -5`, `git worktree list` and `git ls-files --others --exclude-standard`. Uncommitted work may be someone else's; a delegated run may live in `../zotero-mcp-worker.wt/<task>` on its own branch; re-read a file's header before you rewrite it. Never stage, revert or commit a dirty path you did not create.
2. **Read the `AGENTS.md` that owns the change, in full.** The root file for the shared rules, commands and the docs/tests rule; the workspace file for the invariants your edit has to keep. A change that crosses workspaces is governed by each — `references/cross-workspace-flows.md` names the seam.
3. **Open `references/repository-map.md`** and take the row for the task in hand. Each row names the governing instruction, the implementation file and the check that proves it.
4. **Verify current behaviour in source and tests, not in prose.** A README claim is a claim; the workspace's `src/` and `tests/` are the state. When they disagree, the code wins and the document is a defect to report. `docs/planning/01-milestones.md` is declared intent, never status; deployed behaviour is never inferred from source, tests or workflows — use the live check command and say what you ran.
5. **Before writing, take a worktree and claim it.** `git worktree add ../zotero-mcp-worker.wt/<task> -b <task> origin/main`; the primary checkout is the merge target, and an edit left there blocks other tasks' dispatches. Install `bun install` only in that worktree when the gate needs workspace dependencies; onboarding itself installs nothing. Create the claim with `python3 -I ~/.hermes/skills/autonomous-ai-agents/omp/scripts/state.py init --repo <primary> --task <task>` — it writes `<primary>/.work/<task>/STATE.md`; fill your own worktree row and Claims paths (delete other sessions' prefilled rows, never claim their paths), then prove it with `state.py check` on the same arguments. A hand-written file fails the gate; a `.work/` inside the worktree is invisible to it. Other tasks' claims and dirty paths are read-only; one commit changes one path, and `main` is PR-only (never `checkout`/`switch` in the primary tree).
6. **State four things before continuing.** One line each: the **owner** — which workspace's file, and which `AGENTS.md` governs it; the **contract** that constrains the change — an invariant, the append-only migration rule, a pinned compatibility date; **overlapping local work** — dirty paths, other worktrees, `.work/<task>/STATE.md` claims; and the **first check** you will run. If you cannot name all four, you are still orienting: read, do not edit. Then do the task.
7. **Check at the right level.** `bun run check` is local and hermetic (types, lint, workerd tests, map, migrations, links, markers, n8n workflow checks); `bun run verify` needs a running endpoint and a real key and only reads; `bun run verify:write` mutates one named live library and requires `--allow-write`; migrations are applied to remote D1 before the Worker merge, never exercised as a production test. A green local gate says nothing about upstream behaviour; a green read check says nothing about writes. Live checks are separate authorization, never part of onboarding.
8. **Surface conflicts you cannot resolve.** If the plan and the code, or a document and a test, disagree in a way no instruction decides, say so plainly with both sides quoted. Do not pick silently.

## Pitfalls

- **`npm` is retired here.** The toolchain is bun: `bun run check`, `bunx wrangler …`, `bun.lock` is the lockfile. A command block that says `npm` predates the migration and should be reported, not followed.
- **A green `bun run check` says nothing about upstream behaviour.** It proves types, lint and the protocol inside workerd with Zotero stubbed. The live integration is `bun run verify`, which needs a running endpoint and a real key; `bun run verify:write` mutates a real library and needs `--allow-write` plus an explicit library.
- **The test runtime's workerd lags wrangler's.** There are six configs — `apps/mcp/vitest.config.ts`, `apps/auth/vitest.config.ts`, `apps/dashboard/vitest.config.ts`, `apps/landing/vitest.config.ts`, `packages/core/vitest.config.ts` and `packages/mcp-core/vitest.config.ts` — and each pins its `miniflare.compatibilityDate` deliberately. Raise one only with the production date in the same change and prove that config; dashboard and landing also run jsdom/workers suites.
- **The suite is hermetic; `.dev.vars` is not needed to run it.** Each workspace's test config binds its own test values and stubs its upstreams (Google, Mailjet, PayPal, Zotero, renderer, n8n), so `bun run test` passes on a fresh clone. `.dev.vars` is what local dev and the live verify scripts read; creating it does not change the suite, and its absence does not fail one. If an auth test expects `500`, that is the fail-closed path being asserted, not a missing secret.
- **Non-Zotero upstreams are more than the renderer.** `apps/mcp` calls the Python renderer at `RENDER_URL`, PayPal, Ko-fi, Mailjet and (through the n8n stack) Gmail; `apps/mcp` and `apps/auth` both send mail through `@zmcp/core`'s `sendMail`; `apps/auth` calls Google token/JWKS endpoints; `apps/n8n` forwards Ko-fi webhooks to `apps/mcp` and sends Gmail; `apps/dashboard` calls the auth and MCP Workers; `apps/landing` serves static HTML with no Worker bindings. None writes Zotero except the MCP Worker's Zotero client. Do not describe the renderer as the only external dependency.
- **Never edit another task's `.work/<id>/STATE.md`; always create and fill your own by tool.** The file is the channel between sessions, so treating `.work/` as off-limits leaves the next session a dirty tree nobody explained. `.work/` is gitignored and private to a checkout; every commit changes one path and a merged PR is a deploy.
- **Migrations are append-only and remote-applied before merge.** Add `NNNN_name.sql` under `packages/core/migrations/`; never edit an applied one or apply a production migration as a test. Follow `packages/core/docs/01-schema-and-migrations.md`; from `apps/mcp` use the remote `wrangler d1 migrations` command with any inherited `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` unset, and verify the columns exist before merging. `check:migrations` proves names, prefixes and local schema build only, not that remote D1 has it.
- **Deployed behaviour is not in the checkout.** The `wrangler.jsonc` says what would be deployed; CI deploys on `main`; app READMEs may lag a copy change. Read source for contracts, tests for what is checked, and a live read-only check for what is deployed. Never print secret values or commit `.dev.vars`; only a `.dev.vars.example` template is tracked.

## Verification

```
node .agents/skills/onboarding/scripts/check_repository_map.mjs
python3 .agents/skills/onboarding/scripts/check_md_links.py AGENTS.md README.md apps packages docs
git diff --check
```

The map checker exits non-zero on an indexed path that does not exist or is untracked, a required document or source that is not indexed, a playbook nothing links to, or an ownership needle naming a file that moved. The link checker exits non-zero on a relative link pointing at a file that is not there. Run each one directly rather than through a pipe: a pipe reports the last command's status, so a missing script reads as a pass. Onboarding itself is read-only: it must not install, deploy, or call the live endpoint.

## Keeping this current

Update the map and this file when a boundary moves, not on every change: a new or renamed source file, a new tool or a change to the routing/auth surface, a new authority document, or the toolchain changing again. Ordinary implementation edits are verified from the checkout, not written here — status belongs in `git log` and `.work/<task>/STATE.md`, never in the map.

A new playbook must be linked from this file or from another playbook: the checker fails an orphan, because a guide nothing routes to will never be read.

**The gate runs the checkers.** `bun run check` calls `bun run check:map`, `bun run check:links`, `bun run check:markers`, `bun run check:migrations` and `bun run check:n8n`, so a moved path, a broken link, an unlinked playbook, a duplicate migration prefix or a merge conflict left in a file fails the same gate as a failing test. That covers paths. It cannot cover a claim: when a rule moves from one file to another, every path still resolves and this skill keeps sending an agent to the old home. That is what the ownership list inside `scripts/check_repository_map.mjs` is for — move a rule and add its new home there in the same commit, and the checker will hold you to it.

**It also holds the workspace instructions to the root.** A workspace `AGENTS.md` is what an agent opens when it is routed "the app owns the Worker contract", so a workspace file that never names the root `AGENTS.md` gives that agent the app's rules and none of the repository's — no worktree, no claims, no secrets rule — and silence reads as "nothing else applies". The checker fails any `apps/*/AGENTS.md` or `packages/*/AGENTS.md` that does not name the root, so add the pointer when you add a workspace: shared rules stay in the root, the workspace file adds only what it enforces.
