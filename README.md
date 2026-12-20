# Eisora

This repository, `zotero-mcp-worker`, is the code behind Eisora: an [MCP](https://modelcontextprotocol.io) server that exposes Zotero libraries — your own and every group the key can reach — for reading and writing through the **Zotero Web API**, running on Cloudflare Workers. The deployed server still identifies itself as `zotero-mcp`, at `zotero-mcp.syn-forge.com`; the public page is at `eisora.syn-forge.com`.

## Why this exists

Zotero's local API (`127.0.0.1:23119`) only answers on the machine running Zotero. Cloud-hosted clients — Claude Duet, claude.ai custom connectors, anything that reaches tools over the public internet — can never see it. Cloudflare Duet in particular inherits the connectors on your Claude account, and custom connectors must be reachable `https://` endpoints.

So this Worker sits in the middle: it holds a Zotero **Web API** key as a secret and speaks MCP over Streamable HTTP. Nothing on the client side touches your Zotero install.

## Tools

Twenty tools: twelve read, eight write.

### Read

| Tool                     | What it does                                                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `zotero_libraries`       | List every library the key can reach: the account's own first, then each group, with id, name and the key's permissions                  |
| `zotero_search`          | Search titles/creators/years (or full text with `qmode: everything`); returns `KEY \| Author (Year) \| Title \| type` lines              |
| `zotero_get_item`        | Full record: creators, venue, DOI, abstract, tags, collections, attachments, in-text citation                                            |
| `zotero_list_children`   | Child items of one item: attachments by key/filename/type/link mode, notes by key plus the first 200 characters of text                  |
| `zotero_get_note`        | A note's full text: readable plain text by default (`format: text`), or the stored HTML untouched (`format: html`)                       |
| `zotero_get_annotations` | A PDF attachment's highlights and page notes: type, colour, page label/index, quoted text and comment                                    |
| `zotero_download_pdf`    | Store a copy of a PDF attachment in the server's own R2 bucket; returns the object key and size; `inline` also attaches a PDF up to 8 MB |
| `zotero_pdf_pages`       | Render up to 5 pages of a PDF attachment to PNGs in the server's R2 bucket; `inline` attaches the pages as images                        |
| `zotero_citation`        | Render bibliography entries + in-text citations in any CSL style, from the records                                                       |
| `zotero_fulltext`        | Read Zotero's indexed PDF text: the whole text by default, or a window via `maxChars`/`offset`                                           |
| `zotero_collections`     | List collections with keys and item counts                                                                                               |
| `zotero_tags`            | List tags with item counts, most used first                                                                                              |

Every tool that takes one Zotero key accepts it under any of `key`, `itemKey`, `attachmentKey` or `noteKey`, whichever name that tool's schema uses. The schemas keep the precise name — a key addressing an attachment is still called `attachmentKey` — but a caller that has just used another tool is not punished for reaching for the name it typed a moment ago.

Reads issue `GET` only. Ten of the twelve read tools are annotated `readOnlyHint: true`; the two that store a copy in the server's own R2 bucket (`zotero_download_pdf`, `zotero_pdf_pages`) declare `readOnlyHint: false` with `destructiveHint: false` and `idempotentHint: true`, because they do write to this Worker's storage even though nothing in Zotero changes. Calling a write a read would tell a client that gates confirmations on the hint that no confirmation is needed. `zotero_download_pdf` keys the whole file `pdfs/<library type>-<library id>/<attachmentKey>/<filename>`; it refuses a linked (not imported) file, a non-PDF, bytes over 50 MB, a missing file (`404`) and a key without file read access (`403`), each with its own message, and it reports the stored size rather than returning the bytes.

`zotero_pdf_pages` posts that same PDF to a separate renderer service and stores each rendered page under `pdfs/<library type>-<library id>/<attachmentKey>/pages/page-<n>.png`, reporting one line per page with the object key, the stored byte size and the pixel dimensions. It renders at most 5 pages per call (`pages` is `first` by default, or a comma-separated 1-based list such as `1,3,5`) at 120 dpi by default and 150 at most; it refuses a longer list, a higher dpi and a non-PDF attachment before the renderer is contacted, and distinguishes a renderer that is down (rendering unavailable, `zotero_download_pdf` still works), a token the renderer rejects (a deployment problem) and the renderer's own refusal of the request. Pass `inline: true` for **one** page to receive the PNG as an image content block the model can actually look at — the R2 copy is still written, so the key stays usable, and a multi-page request with `inline` is refused before anything is fetched.

`zotero_fulltext` reads Zotero's stored index rather than re-parsing the PDF, and returns the **whole** text by default — a caller asking for a paper gets a paper, not a slice. `maxChars` takes a shorter window and `offset` chooses where it starts; only a document past 200,000 characters is cut, and that cut states the exact offset that continues it. An offset past the end is refused rather than answered with an empty success.

### Choosing a library

Every tool takes one optional `library` argument — all twenty, read and write — so the library is chosen per call instead of being fixed at deploy time:

| `library`                               | Target                                                                                                                |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| omitted                                 | the deployment default (`ZOTERO_LIBRARY_TYPE`/`ZOTERO_LIBRARY_ID`), or the account's own library when those are unset |
| `user`, `me`, `mine`, or the account id | the account's own library                                                                                             |
| a numeric id                            | the group with that id                                                                                                |
| a group name                            | that group, matched case-insensitively (an exact name first, then a unique substring)                                 |

Call `zotero_libraries` first: it is the only trustworthy list of what the key can reach, and it reports the permissions the key holds on each library. A name that matches nothing is refused with the available list rather than guessed at, and no tool quietly falls back to a different library. `ZOTERO_USER_ID` is only needed when the account id cannot be discovered from the key.

### Write

| Tool                       | Arguments                                                                         | What it does                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `zotero_create_item`       | `items` — 1–50 × `{itemType, fields, creators?, tags?, collections?}`, `library?` | Create items in one batched request                                                                            |
| `zotero_update_item`       | `items` — 1–50 × `{key, fields, version?}`, `library?`                            | Overwrite fields on existing items. An omitted `version` is read first; a stale one is retried once            |
| `zotero_trash_item`        | `keys` — 1–50, `library?`                                                         | Move items to the trash. Recoverable, and they appear in `/items/trash`                                        |
| `zotero_restore_item`      | `keys` — 1–50, `library?`                                                         | Put trashed items back in the library                                                                          |
| `zotero_delete_item`       | `keys` — 1–50, `confirm`, `library?`                                              | Permanently delete items. `confirm` must equal the comma-joined key list exactly, or the tool refuses. No undo |
| `zotero_create_collection` | `name`, `parentCollection?`, `library?`                                           | Create a collection, optionally nested                                                                         |
| `zotero_update_collection` | `key`, `name?`, `parentCollection?`, `library?`                                   | Rename or move a collection                                                                                    |
| `zotero_delete_collection` | `key`, `confirm`, `library?`                                                      | Permanently delete a collection. `confirm` must equal the key                                                  |

All eight write tools declare `readOnlyHint: false`. The item tools declare `destructiveHint: true` for update, trash and permanent delete — an overwrite destroys the value it replaces, a permanent delete destroys the item — and `idempotentHint: false` for create and permanent delete. Clients that surface these hints use them to gate their confirmation prompts, so the hints are part of the contract, not decoration.

Every write tool also takes the shared `library` argument, so a write names its target as explicitly as a read does. An omitted `library` follows the same default and is never a shortcut to "some other library".

## Writes

**Trash is the default removal.** `zotero_trash_item` sets `deleted: 1` and `zotero_restore_item` sets it back to `0`; trashed items are listed by `/items/trash`.

**Permanent delete requires `confirm`.** `zotero_delete_item` takes a `confirm` argument that must exactly equal the comma-joined key list, and `zotero_delete_collection` takes the key. Anything else is refused. There is no undo: `DELETE /items/<key>` removes the item from the library, from `?includeTrashed=1` and from `/items/trash` alike.

**Every modifying request is versioned.** Updates send `If-Unmodified-Since-Version`. Omitting it would be `428` and a stale version is `412`, so a concurrent edit cannot be silently clobbered — the write client re-reads the object and retries once, bounded.

**Writes can be turned off.** Set `ZOTERO_WRITE_ENABLED="false"` and the Worker is read-only again: the twelve read tools keep working and every write tool refuses. That switch is global — no `library` argument can narrow it — and it is the supported setting whenever the key reaches a library whose records you would not want changed.

**Annotations mark what is destructive.** See the table above; a permanent delete is distinguishable from a trash without reading the description.

## Setup

1. **Create a Zotero Web API key** at <https://www.zotero.org/settings/keys> → _Create new private key_. Grant **write** access to every library you want the tools to be able to change: your own library, and each group. A group left at read-only is still listed by `zotero_libraries`, and its writes are then rejected by Zotero rather than by this Worker. A key without any write scope still serves the twelve read tools. Note the numeric **userID** shown on the same page; it is the fallback for `ZOTERO_USER_ID` and the id used to look up groups.
2. **Note the ids you will address.** Your own library → your userID, or just `user`. A group → `/groups` in the API; the group `id` is the numeric one, not the name. Once the key works, `zotero_libraries` lists both, which is the simplest way to see what a key can actually reach.
3. **Install and set secrets:**

```bash
bun install                                # from the repository root: one lockfile
cp .dev.vars.example apps/mcp/.dev.vars    # for local dev, then edit
cd apps/mcp                                 # wrangler reads this workspace's config and .dev.vars
bunx wrangler login                         # once
bunx wrangler secret put ZOTERO_API_KEY
bunx wrangler secret put RENDER_TOKEN     # the page renderer's X-Render-Token
```

`RENDER_URL` (the renderer's base URL) is a plain var in `apps/mcp/wrangler.jsonc`, not a secret. Without the URL and the secret, `zotero_pdf_pages` refuses with a message naming both and everything else keeps working.

4. **Set the default library in `apps/mcp/wrangler.jsonc`** if you want one (`ZOTERO_LIBRARY_TYPE` = `group` or `user`, `ZOTERO_LIBRARY_ID` = the numeric id); leave both unset and the default is the account's own library. `ZOTERO_USER_ID` is optional and only matters when the account id cannot be discovered from the key. Write support, write concurrency and batch size sit next to them: `ZOTERO_WRITE_ENABLED`, `ZOTERO_MAX_CONCURRENCY`, `ZOTERO_MAX_BATCH`. Then `bun run cf-typegen` from the root if the bindings changed.
5. **Create the PDF bucket** that `zotero_download_pdf` and `zotero_pdf_pages` store copies in: `bunx wrangler r2 bucket create zotero-mcp-pdfs`. `apps/mcp/wrangler.jsonc` binds it as `PDF_BUCKET`; the binding names a bucket that must already exist, it does not create one. Whole files land under `<attachmentKey>/<filename>` and rendered pages under `<attachmentKey>/pages/page-<n>.png`.

## Checks

```bash
bun run typecheck     # tsc --noEmit
bun run lint          # biome check .   (add --write to fix)
bun run test          # vitest, inside the real Workers runtime
bun run verify        # MCP reads against a running endpoint
bun run verify:write  # CRUDL round trip; mutates a real library, see below
bun run check         # typecheck + lint + tests
```

`bun run test` runs in workerd via `@cloudflare/vitest-plugin`, so a passing suite means the Worker itself answered. `apps/mcp/tests/shape.test.ts` covers the formatting helpers; `apps/mcp/tests/item-detail.test.ts` covers the children, note and annotation reads; `apps/mcp/tests/pdf.test.ts` covers the PDF download and the R2 object it stores; `apps/mcp/tests/pdf-pages.test.ts` covers page rendering, the R2 objects it stores and every refusal, stubbing Zotero and the renderer as two different hosts so a test can prove the renderer was never contacted; `apps/mcp/tests/mcp.test.ts` drives the real request path through `SELF.fetch` and stubs Zotero at the global `fetch` boundary. The suite also covers `@zmcp/core` (`apps/mcp/tests/crypto.test.ts`, `reach.test.ts`, `tenants.test.ts`), because that is where the D1 and workerd bindings are configured.

`apps/mcp/scripts/verify.mjs` is the end-to-end check against real library data, and it is the only read-side check that proves the Zotero integration and the routing surface: the tool list must be exactly the twenty documented tools, every one must declare `library` as an optional string, and `zotero_libraries` must list at least the account library with a permissions block.

`apps/mcp/scripts/verify-write.mjs` is the write-side equivalent: it creates an item under a unique `verif…` title prefix, reads it back, updates it, confirms the update landed, trashes it, confirms it is gone from search, restores it, confirms it is live again, then trashes and permanently deletes it — plus a collection create/rename/delete round trip. It also asserts the two safety properties that matter: a mismatched `confirm` is refused, and a refused delete leaves the item in place.

It refuses to run unless you pass **both** `--allow-write` and the library to write to, and it prints the library it resolved before the first write:

```bash
bun apps/mcp/scripts/verify-write.mjs http://127.0.0.1:8787 --allow-write --library user
```

A personal library is the only target it reaches without being asked twice. A group has to be named explicitly — `--library Thesis_BJY` or `--library 6767052` — and additionally needs `--allow-group-write`, and it must resolve through `zotero_libraries`; a target that cannot be resolved is refused rather than guessed at. Every tool call the run makes names its library explicitly, so the deployment default never decides where a write lands.

Writing to a group mutates records other people share, so treat it as a deliberate act. `--purge` adds a permanent-delete sweep of the run's leftovers in the `finally` block; without it, anything left behind is trashed rather than destroyed and stays identifiable by its `verif…` prefix.

## Dependencies

Kept deliberately small:

| Dependency                  | Why it earns its place                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `wrangler`                  | Build, dev and deploy. Mandatory.                                                                        |
| `@cloudflare/vitest-plugin` | Unit and protocol tests in the real Workers runtime, ~1s for the suite. This is the iteration-speed win. |
| `vitest`                    | Test runner. Pinned to `^4.1.12`; the plugin also supports `^5`, but no 5-only feature was needed.       |
| `@biomejs/biome`            | One tool for lint and format, no plugin graph to maintain.                                               |
| `typescript`                | Types over the Worker source and tests.                                                                  |

Deliberately **not** added: the MCP TypeScript SDK (the protocol layer here is ~250 lines with every rule visible, verified against the spec, and dual-era support in the SDK would need auditing first), `zod` (hand-written argument checks return better messages to the model for nineteen tools), and `hono` (two routes). None of them solved a problem this server has.

`apps/mcp/scripts/verify.mjs` asserts behaviour, not just status codes: it checks that auth is enforced, the handshake negotiates, the read tools are listed, `zotero_libraries` reports the account library and a permissions block, every tool accepts `library`, a search returns real item keys, a record round-trips, a citation renders, indexed full text comes back, and that unknown tools, unknown methods, a bad protocol version and `GET /mcp` fail the way the spec says they should. Point it at a deployment by passing the URL: `bun apps/mcp/scripts/verify.mjs https://zotero-mcp.syn-forge.com/mcp`.

## Deploy

Merging a change to `apps/mcp` or `packages/core` into `main` publishes the Worker: `.github/workflows/mcp.yml` runs the checks, deploys, and then confirms the live host answers `401` on `/mcp` without a credential. `main` is protected, so the change arrives as a pull request (see the root `AGENTS.md`). `bun run deploy` is what that workflow runs; it is not a step to repeat by hand.

The Worker is published at `https://zotero-mcp.syn-forge.com` — its custom domain, and the only endpoint to configure anywhere. The production `*.workers.dev` hostname is kept alive solely as a 308 redirect to it, so an old link still lands correctly, and preview URLs are deliberately not redirected. `GET /health` is unauthenticated and returns liveness only; everything else needs an OAuth token issued by `auth.syn-forge.com` (a person signs in with Google, stores their own Zotero key on the dashboard, and the assistant is then given a token that names their tenant). Production runs with `TENANCY_MODE=on`; the shared operator token `MCP_AUTH_TOKEN` is retired there (issue #59).

**Current deployment (2026-12-19):** `https://zotero-mcp.syn-forge.com` — Cloudflare account `97b3e2bcddc2e99261da9fb3fbf86587`, default library the thesis group `6767052`, version `591a6ead`. Verified live: `GET /health` `200` with a valid certificate, an authenticated `tools/list` returning 20 tools over the custom domain, and the `workers.dev` host answering `308` with `Location: https://zotero-mcp.syn-forge.com/…`.

## Connect it to Claude

On **claude.ai** (the connector belongs to your account, which is what Duet reads):

1. Settings → **Connectors** → **Add custom connector**.
2. URL: `https://zotero-mcp.syn-forge.com/mcp`
3. Leave the sign-in method on **OAuth**. Claude opens a Google sign-in on `auth.syn-forge.com`; sign in with the same Google account you used on the dashboard (`https://dash.eisora.syn-forge.com`), where your Zotero key is stored, and approve the consent page.
4. Save, then ask the assistant which tools it has from that connector. `zotero_libraries` should show your own library plus every group your key can reach. Your key is stored on the dashboard first; an account with no stored key is refused.

## Security notes

- Every request needs a credential. With none, `/mcp` answers `401` with the OAuth challenge; the shared operator token no longer authenticates anything in production. `TENANCY_MODE=off`, kept only for local development, answers `500` when no token is set rather than serving a library to everyone.
- **The Zotero key now needs write scope on every library you expose, and that is a bigger blast radius than one library.** A leaked token no longer just reads: it can rewrite and permanently delete records in every group the key can reach, and `zotero_libraries` will tell it exactly which those are. Grant write only where you mean it.
- Permanent delete cannot be undone. Keep `zotero_delete_item` behind a client that shows you the confirmation it requires, and prefer `zotero_trash_item` for anything you might want back.
- For anything you only want to read, set `ZOTERO_WRITE_ENABLED="false"`. The switch is global — it covers every library the Worker can reach, and no `library` argument narrows it — so it is the right setting when the key can reach a group whose records must not change.
- The endpoint is public: the custom domain has no access control of its own, only the OAuth token, so a person revokes an assistant's access by disconnecting their key on the dashboard.
- A shared group library is visible to every collaborator on it; anyone holding the token reads all of it, and can now change it, along with every other writable group the key reaches.
- `ZOTERO_API_KEY` and the keyring live only in Worker secrets. `.dev.vars` is gitignored.

## Layout

```
apps/mcp/                 the deployed Worker (@zmcp/mcp)
  src/index.ts            routing + bearer-token auth
  src/mcp.ts              JSON-RPC 2.0 / Streamable HTTP (stateless, no session id)
  src/tools.ts            the tools: read records plus the batched write surface, the `library` argument, output shaping
  src/zotero.ts           Zotero Web API client: library discovery and routing, GET reads, versioned batched writes
  src/shape.ts            record types and LLM-friendly formatting
  src/render.ts           client for the external PDF page renderer
  tests/                  this Worker's behaviour, in workerd
  docs/                   how to run the two end-to-end checks
  scripts/verify.mjs      end-to-end read checks and the routing surface, over real HTTP
  scripts/verify-write.mjs end-to-end CRUDL checks, opt-in, one library at a time
  wrangler.jsonc          bindings, vars, secrets, D1 migrations directory, canonical route
packages/core/            request-time logic both Workers need (@zmcp/core)
  src/crypto.ts           AES-GCM credential crypto with the tenant id as AAD
  src/tenants.ts          prepared D1 statements for accounts, tenants, credentials and usage
  src/reach.ts            pure selector -> library resolution against the key's reachable set
  tests/                  crypto, reach and the D1 repository, in workerd with a real database
  docs/                   the schema and why it is applied once
  migrations/             the D1 schema, append-only once applied remotely
apps/dashboard/           the Connect page today; terms and usage to follow
apps/landing/             the Eisora page (live); terms and privacy policy to follow
docs/planning/            the milestone plan and the M0 evidence; material that spans the workspaces
```

Every workspace carries its own `AGENTS.md`, `tests/` and `docs/`. A test sits beside the code it exercises — `packages/core/tests` for a shared module, `apps/mcp/tests` for the Worker — and the root `bun run check` runs both suites.

`@zmcp/core` is TypeScript source with no build step: both Workers import it directly, and the root `bun.lock` is the only lockfile.
