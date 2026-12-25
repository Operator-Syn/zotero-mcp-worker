# Running your own deployment

The hosted service at `zotero-mcp.syn-forge.com` is one deployment of this Worker. This page is how to run your own: the Zotero key, the secrets, the bucket, the checks and the deploy.

## Single-user server with Docker

This page covers the hosted Worker. If you want one person's server on Bun instead of the Worker, `apps/selfhost` ships container images, a distribution compose file and an env template; the pull-and-compose guide is [apps/selfhost/docs/deployment/01-docker.md](../../selfhost/docs/deployment/01-docker.md). Its images are published only by a version tag, are public (they inherit this repository's visibility), and serve local agents with a bearer token; opt-in Google OAuth for the web connectors over public HTTPS is built into the server (`MCP_AUTH_MODE`, guide in [apps/selfhost/docs/sign-in/01-connect-claude-and-chatgpt.md](../../selfhost/docs/sign-in/01-connect-claude-and-chatgpt.md)).

## 1. Create a Zotero Web API key

At <https://www.zotero.org/settings/keys> → _Create new private key_. Grant **write** access to every library you want the tools to be able to change: your own library, and each group. A group left at read-only is still listed by `zotero_libraries`, and its writes are then rejected by Zotero rather than by this Worker. A key without any write scope still serves the twelve read tools.

Note the numeric **userID** shown on the same page; it is the fallback for `ZOTERO_USER_ID` and the id used to look up groups.

## 2. Note the ids you will address

Your own library → your userID, or just `user`. A group → `/groups` in the API; the group `id` is the numeric one, not the name. Once the key works, `zotero_libraries` lists both, which is the simplest way to see what a key can actually reach.

## 3. Install and set secrets

```bash
bun install                                # from the repository root: one lockfile
cp .dev.vars.example apps/mcp/.dev.vars    # for local dev, then edit
cd apps/mcp                                 # wrangler reads this workspace's config and .dev.vars
bunx wrangler login                         # once
bunx wrangler secret put ZOTERO_API_KEY
bunx wrangler secret put RENDER_TOKEN     # the page renderer's X-Render-Token
```

`RENDER_URL` (the renderer's base URL) is a plain var in `apps/mcp/wrangler.jsonc`, not a secret. Without the URL and the secret, `zotero_pdf_pages` refuses with a message naming both and everything else keeps working.

## 4. Set the default library

In `apps/mcp/wrangler.jsonc`, if you want one: `ZOTERO_LIBRARY_TYPE` = `group` or `user`, `ZOTERO_LIBRARY_ID` = the numeric id. Leave both unset and the default is the account's own library. `ZOTERO_USER_ID` is optional and only matters when the account id cannot be discovered from the key.

Write support, write concurrency and batch size sit next to them: `ZOTERO_WRITE_ENABLED`, `ZOTERO_MAX_CONCURRENCY`, `ZOTERO_MAX_BATCH`. Then `bun run cf-typegen` from the root if the bindings changed.

## 5. Create the PDF bucket

`zotero_download_pdf` and `zotero_pdf_pages` store copies in an R2 bucket:

```bash
bunx wrangler r2 bucket create zotero-mcp-pdfs
```

`apps/mcp/wrangler.jsonc` binds it as `PDF_BUCKET`; the binding names a bucket that must already exist, it does not create one. Whole files land under `<attachmentKey>/<filename>` and rendered pages under `<attachmentKey>/pages/page-<n>.png`.

## Checks

```bash
bun run typecheck     # tsc --noEmit
bun run lint          # biome check .   (add --write to fix)
bun run test          # vitest, inside the real Workers runtime
bun run verify        # MCP reads against a running endpoint
bun run verify:write  # CRUDL round trip; mutates a real library, see below
bun run check         # typecheck + lint + tests
```

`bun run test` runs in workerd via `@cloudflare/vitest-plugin`, so a passing suite means the Worker itself answered. The suite covers the request path, the tool shaping, the PDF download and page renders, and the shared `@zmcp/core` modules (crypto, reach, tenants), because that is where the D1 and workerd bindings are configured.

`bun run verify` is the read-side end-to-end check against real library data: the tool list must be exactly the twenty documented tools, every one must declare `library` as an optional string, and `zotero_libraries` must list at least the account library with a permissions block. [01-verify.md](01-verify.md) has the details.

`bun run verify:write` is the write-side equivalent: create, read back, update, trash, restore, permanent delete, plus a collection round trip. It refuses to run unless you pass **both** `--allow-write` and the library to write to, and it prints the library it resolved before the first write:

```bash
bun apps/mcp/scripts/verify-write.mjs http://127.0.0.1:8787 --allow-write --library user
```

A personal library is the only target it reaches without being asked twice. A group has to be named explicitly — `--library Thesis_BJY` or `--library 6767052` — and additionally needs `--allow-group-write`, and it must resolve through `zotero_libraries`; a target that cannot be resolved is refused rather than guessed at. Every tool call the run makes names its library explicitly, so the deployment default never decides where a write lands. Writing to a group mutates records other people share, so treat it as a deliberate act. `--purge` adds a permanent-delete sweep of the run's leftovers in the `finally` block; without it, anything left behind is trashed rather than destroyed and stays identifiable by its `verif…` prefix. [02-verify-write.md](02-verify-write.md) has the flags and the refusals.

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

## Deploy

Merging a change to `apps/mcp` or `packages/core` into `main` publishes the Worker: `.github/workflows/mcp.yml` runs the checks, deploys, and then confirms the live host answers `401` on `/mcp` without a credential. `main` is protected, so the change arrives as a pull request (see the root `AGENTS.md`). `bun run deploy` is what that workflow runs; it is not a step to repeat by hand.

The Worker is published at `https://zotero-mcp.syn-forge.com` — its custom domain, and the only endpoint to configure anywhere. The production `*.workers.dev` hostname is kept alive solely as a 308 redirect to it, so an old link still lands correctly, and preview URLs are deliberately not redirected. `GET /health` is unauthenticated and returns liveness only; everything else needs an OAuth token issued by `auth.syn-forge.com` (a person signs in with Google, stores their own Zotero key on the dashboard, and the assistant is then given a token that names their tenant). Production runs with `TENANCY_MODE=on`; the shared operator token `MCP_AUTH_TOKEN` is retired there (issue #59).

## Connect it to Claude

On **claude.ai** (the connector belongs to your account, which is what Duet reads):

1. Settings → **Connectors** → **Add custom connector**.
2. URL: `https://zotero-mcp.syn-forge.com/mcp`
3. Leave the sign-in method on **OAuth**. Claude opens a Google sign-in on `auth.syn-forge.com`; sign in with the same Google account you used on the dashboard (`https://dash.eisora.syn-forge.com`), where your Zotero key is stored, and approve the consent page.
4. Save, then ask the assistant which tools it has from that connector. `zotero_libraries` should show your own library plus every group your key can reach. Your key is stored on the dashboard first; an account with no stored key is refused.

## Security notes

- Every request needs a credential. With none, `/mcp` answers `401` with the OAuth challenge; the shared operator token no longer authenticates anything in production. `TENANCY_MODE=off`, kept only for local development, answers `500` when no token is set rather than serving a library to everyone.
- **The Zotero key needs write scope on every library you expose, and that is a bigger blast radius than one library.** A leaked token no longer just reads: it can rewrite and permanently delete records in every group the key can reach, and `zotero_libraries` will tell it exactly which those are. Grant write only where you mean it.
- Permanent delete cannot be undone. Keep `zotero_delete_item` behind a client that shows you the confirmation it requires, and prefer `zotero_trash_item` for anything you might want back.
- For anything you only want to read, set `ZOTERO_WRITE_ENABLED="false"`. The switch is global — it covers every library the Worker can reach, and no `library` argument narrows it — so it is the right setting when the key can reach a group whose records must not change.
- The endpoint is public: the custom domain has no access control of its own, only the OAuth token, so a person revokes an assistant's access by disconnecting their key on the dashboard.
- A shared group library is visible to every collaborator on it; anyone holding the token reads all of it, and can now change it, along with every other writable group the key reaches.
- `ZOTERO_API_KEY` and the keyring live only in Worker secrets. `.dev.vars` is gitignored.
