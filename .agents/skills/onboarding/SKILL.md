---

name: zotero-mcp-worker-onboarding
description: "Use when entering or resuming the Eisora (zotero-mcp Worker) repo: task → owner, contract, check."
version: 0.2.0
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
terminal   git status --short --branch  and  git log --oneline -5
read_file  AGENTS.md                        the workspace map, the root commands, the docs/tests rule
read_file  references/repository-map.md     your task's row: governing rule, implementation, check
read_file  <app|packages>/…/AGENTS.md       the workspace that owns the change — its invariants are binding
read_file  README.md                        the design narrative, by section
```

Four `AGENTS.md` files govern, and they split by owner: the root one for the workspace map, the commands and the "each workspace owns its `tests/` and `docs/`" rule; `apps/mcp/AGENTS.md` for the Worker's invariants (reads are `GET` only, one batched write client, versioned writes, permanent delete needs `confirm`, the library is a routing argument, fail closed, one canonical hostname); `apps/auth/AGENTS.md` for the authorization server (Google sign-in, HMAC state, consent before a code, S256 only, a Connect browser session separate from the grant, and key intake that validates at Zotero but never reads library data, while the MCP Worker never reads Google credentials); `packages/core/AGENTS.md` for the schema, the AAD rule and the no-`env` rule. Reading the root file alone leaves you without the invariants your change has to keep.

Load a README section rather than the whole file: it is about 24 KB and the map says which part answers which question.

Two playbooks carry what the map cannot: `references/cross-workspace-flows.md` when a change crosses `apps/mcp` and `packages/core`, and `references/recovering-interrupted-work.md` when you are resuming someone's half-finished run.

## Two depths

A question about where something lives, or a small edit whose owner is obvious, ends after the map row plus one read of the file it names — and the row's check if you changed something. Substantial implementation, review, or interrupted-work recovery goes through all eight steps below. Steps 4 to 6 are the ones an agent skips when it is in a hurry, and they are the ones that catch a wrong assumption before it becomes a diff.

## Procedure

1. **Read the live checkout before trusting any document.** `git status --short --branch` and `git log --oneline -5`. Uncommitted work may be someone else's — another session may be editing this checkout, so re-read a file's header before you rewrite it.
2. **Read the `AGENTS.md` that owns the change, in full.** The root file for the workspace map, the commands and the docs/tests rule; `apps/mcp/AGENTS.md`, `apps/auth/AGENTS.md` or `packages/core/AGENTS.md` for the invariants your edit has to keep. A change that crosses them is governed by each — `references/cross-workspace-flows.md` names the seam.
3. **Open `references/repository-map.md`** and take the row for the task in hand. Each row names the governing instruction, the implementation file, and the check that proves it.
4. **Verify the current behaviour in source and tests, not in prose.** A README claim is a claim; the workspace's `src/` and `tests/` are the state. When they disagree, the code wins and the document is a defect to report.
5. **Treat `docs/planning/` as intent, never as status.** `docs/planning/01-milestones.md` describes a multi-tenant service that does not exist yet; the code is single-tenant, one bearer token, one library from configuration. Nothing in `docs/` is a description of what runs today.
6. **A session that will write takes its own worktree first, then claims.** `git worktree add ../<repo>.wt/<task> -b <task> main`, install, prove the gate green there, and do the work in it — the primary checkout is the merge target, and an edit left in it blocks every other task's dispatch, because those refuse on dirty paths they do not own and cannot claim another task's. Once you are in your worktree, `.work/<task>/STATE.md` in the primary is the record of what you touch: a path/owner table for one piece of work. If your task has none, create it (`.work/<task>/`) and list the paths you will touch before the first edit; then read every other task's Claims table and treat what it owns as read-only. Uncommitted work already in the tree may be someone else's, so re-read a file's header before you rewrite it, and never clean or revert what you did not create. A fresh clone has no `.work/` at all — absent means "no local state here", not "no work happened".
7. **State four things before continuing.** One line each: the **owner** — which workspace's file, and which `AGENTS.md` governs it; the **contract** that constrains the change — an invariant, the append-only migration rule, a pinned compatibility date; **overlapping local work** — dirty paths from `git status`, other worktrees from `git worktree list`, and `.work/<task>/STATE.md` claims; and the **first check** you will run. If you cannot name all four, you are still orienting: read, do not edit. Then do the task.
8. **Surface conflicts you cannot resolve.** If the plan and the code, or a document and a test, disagree in a way no instruction decides, say so plainly with both sides quoted. Do not pick silently.

## Pitfalls

- **`npm` is retired here.** The toolchain is bun: `bun run check`, `bunx wrangler …`, `bun.lock` is the lockfile. A command block that says `npm` predates the migration and should be reported, not followed.
- **A green `bun run check` says nothing about upstream behaviour.** It proves types, lint and the protocol inside workerd with Zotero stubbed. The live integration is `bun run verify`, which needs a running endpoint and a real key; `bun run verify:write` mutates a real library and needs `--allow-write` plus an explicit library.
- **The test runtime's workerd lags wrangler's.** There are three configs, `apps/mcp/vitest.config.ts`, `apps/auth/vitest.config.ts` and `packages/core/vitest.config.ts`, and each pins `miniflare.compatibilityDate` below production's on purpose. Raising the production compat date without checking all three pins breaks the suite with a "newest date supported" error.
- **The suite is hermetic; `.dev.vars` is not needed to run it.** `apps/mcp/vitest.config.ts` binds `ZOTERO_API_KEY`, `MCP_AUTH_TOKEN`, `RENDER_URL` and `RENDER_TOKEN` as test values, and `apps/auth/vitest.config.ts` binds placeholder Google credentials and stubs Google itself, so `bun run test` passes on a fresh clone with no local file. `.dev.vars` is what `bun run dev` and the two live verify scripts read; creating it does not change the suite, and its absence does not fail one. If an auth test expects `500`, that is the fail-closed path being asserted, not a missing secret.
- **Two tools write outside Zotero.** `zotero_download_pdf` and `zotero_pdf_pages` store objects in R2; the second also calls an external renderer at `RENDER_URL`. Separately, `apps/auth` calls Google's token and JWKS endpoints during sign-in. Nothing else in the repo touches a non-Zotero upstream, and none of them change Zotero itself.
- **Never edit another task's `.work/<id>/STATE.md`; always write your own.** The file is the channel between sessions, so a session that treats `.work/` as off-limits has no way to announce what it is touching, and the next session finds a dirty tree nobody explained. `.work/` is gitignored and private to this checkout, so it never travels with a clone.

## Verification

```
node .agents/skills/onboarding/scripts/check_repository_map.mjs
python3 .agents/skills/onboarding/scripts/check_md_links.py AGENTS.md README.md apps packages docs
git diff --check
```

The map checker exits non-zero on an indexed path that does not exist, a required document that is not indexed, or a playbook nothing links to. The link checker exits non-zero on a relative link pointing at a file that is not there. Run each one directly rather than through a pipe: a pipe reports the last command's status, so a missing script reads as a pass. Onboarding itself is read-only: it must not install, deploy, or call the live endpoint.

## Keeping this current

Update the map and this file when a boundary moves, not on every change: a new or renamed source file, a new tool or a change to the routing/auth surface, a new authority document, or the toolchain changing again. Ordinary implementation edits are verified from the checkout, not written here — status belongs in `git log` and `.work/<task>/STATE.md`, never in the map.

A new playbook must be linked from this file or from another playbook: the checker fails an orphan, because a guide nothing routes to will never be read.

**The gate runs the checkers now.** `bun run check` calls `bun run check:map`, `bun run check:links` and `bun run check:markers`, so a moved path, a broken link, an unlinked playbook or a merge conflict left in a file fails the same gate as a failing test. That covers paths. It cannot cover a claim: when a rule moves from one file to another, every path still resolves and this skill keeps sending an agent to the old home. That is what the ownership list inside `scripts/check_repository_map.mjs` is for — move a rule and add its new home there in the same commit, and the checker will hold you to it.

**It also holds the workspace instructions to the root.** A workspace `AGENTS.md` is what an agent opens when it is routed "the app owns the Worker contract", so a workspace file that never names the root `AGENTS.md` gives that agent the app's rules and none of the repository's — no worktree, no claims, no secrets rule — and silence reads as "nothing else applies". The checker fails any `apps/*/AGENTS.md` or `packages/*/AGENTS.md` that does not name the root, so add the pointer when you add a workspace: shared rules stay in the root, the workspace file adds only what it enforces.
