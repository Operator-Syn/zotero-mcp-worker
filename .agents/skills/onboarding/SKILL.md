---

name: zotero-mcp-worker-onboarding
description: "Enter the zotero-mcp Worker repo, recover context, find where a task lives."
version: 0.1.0
author: Hermes
metadata:
hermes:
tags: [Onboarding, Workers, MCP, Zotero]
---

# Onboarding: zotero-mcp-worker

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
read_file  AGENTS.md                     the binding rules for changing anything
read_file  references/repository-map.md  the task → path table
read_file  README.md                     the only design document; read the section the map names
```

Load a README section rather than the whole file: it is 22 KB and the map says which part answers which question.

## Procedure

1. **Read the live checkout before trusting any document.** `git status --short --branch` and `git log --oneline -5`. Uncommitted work may be someone else's — another session may be editing this checkout, so re-read a file's header before you rewrite it.
2. **Read `AGENTS.md` in full.** It is short and it is binding: the command table, the invariants (reads are `GET` only, writes go through one batched client, permanent delete is never the default, the library is a routing argument, fail closed, one canonical hostname), and the three verification levels.
3. **Open `references/repository-map.md`** and take the row for the task in hand. Each row names the governing instruction, the implementation file, and the check that proves it.
4. **Verify the current behaviour in source and tests, not in prose.** A README claim is a claim; `apps/mcp/src/` and `apps/mcp/tests/` are the state. When they disagree, the code wins and the document is a defect to report.
5. **Treat `docs/planning/` as intent, never as status.** `docs/planning/01-milestones.md` describes a multi-tenant service that does not exist yet; the code is single-tenant, one bearer token, one library from configuration. Nothing in `docs/` is a description of what runs today.
6. **Check for private state before assuming anything is lost.** `.work/<task>/STATE.md` is this checkout's own note of what was verified, what was not, and the next action. It is gitignored, so a fresh clone will not have it — absent means "no local state here", not "no work happened".
7. **Summarise before continuing.** Three or four lines: the entry points relevant to the task, any local changes that overlap it, and what you could not verify. Then do the task.
8. **Surface conflicts you cannot resolve.** If the plan and the code, or a document and a test, disagree in a way no instruction decides, say so plainly with both sides quoted. Do not pick silently.

## Pitfalls

- **`npm` is retired here.** The toolchain is bun: `bun run check`, `bunx wrangler …`, `bun.lock` is the lockfile. A command block that says `npm` predates the migration and should be reported, not followed.
- **A green `bun run check` says nothing about upstream behaviour.** It proves types, lint and the protocol inside workerd with Zotero stubbed. The live integration is `bun run verify`, which needs a running endpoint and a real key; `bun run verify:write` mutates a real library and needs `--allow-write` plus an explicit library.
- **The test runtime's workerd lags wrangler's.** `vitest.config.ts` pins `miniflare.compatibilityDate` below production's on purpose. Raising the production compat date without checking that pin breaks the suite with a "newest date supported" error.
- **A fresh clone fails 22 tests without `.dev.vars`.** The server fails closed when `MCP_AUTH_TOKEN` is missing, so those assertions read `expected 500 to be 401`. Copy `.dev.vars.example` to `apps/mcp/.dev.vars` before suspecting the code.
- **Two tools write outside Zotero.** `zotero_download_pdf` and `zotero_pdf_pages` store objects in R2; the second also calls an external renderer at `RENDER_URL`. Nothing else in the repo touches a non-Zotero upstream, and none of them change Zotero itself.
- **Do not edit `.work/`, `node_modules/`, `.wrangler/` or `worker-configuration.d.ts`.** The first is private state, the last is generated by `bunx wrangler types`.

## Verification

```
bun check_repository_map.mjs        # from this skill's scripts/ directory
git diff --check                            # no whitespace errors in the tree
```

The checker exits non-zero on a missing indexed path or an uncovered required document. Onboarding itself is read-only: it must not install, deploy, or call the live endpoint.

## Keeping this current

Update the map and this file when a boundary moves, not on every change: a new or renamed source file, a new tool or a change to the routing/auth surface, a new authority document, or the toolchain changing again. Ordinary implementation edits are verified from the checkout, not written here — status belongs in `git log` and `.work/<task>/STATE.md`, never in the map.
