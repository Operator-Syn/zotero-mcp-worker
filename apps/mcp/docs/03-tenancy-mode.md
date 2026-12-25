# Tenant mode: object keys, write gates and the isolation suite

`TENANCY_MODE=on` is production (since issue #59). `TENANCY_MODE=off`, the code default and a local-development mode, runs the single-tenant deployment on the operator's key and fails closed without `MCP_AUTH_TOKEN`. `TENANCY_MODE=on` makes every request carry its own tenant: the bearer token identifies the tenant, its stored Zotero key is decrypted for that request only, and a `library` argument resolves against that key's reachable set and nothing else. This page states what differs where a caller or an operator can see it; the binding rules live in `apps/mcp/AGENTS.md` and `packages/core/AGENTS.md`.

## R2 object keys

The two copy tools write to the `PDF_BUCKET` binding under a namespace chosen by the credential's mode (`objectNamespace` in `packages/mcp-core/src/tools.ts`). The same attachment therefore has two different keys depending on how the request arrived:

| Mode          | Whole file                                                                       | Rendered pages                                                                           |
| ------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Single-tenant | `pdfs/<library type>-<library id>/<attachmentKey>/<filename>`                    | `pdfs/<library type>-<library id>/<attachmentKey>/pages/page-<n>.png`                    |
| Tenant        | `tenants/<tenantId>/pdfs/<library type>-<library id>/<attachmentKey>/<filename>` | `tenants/<tenantId>/pdfs/<library type>-<library id>/<attachmentKey>/pages/page-<n>.png` |

`<library type>` is `user` or `group`, and `<library id>` is the numeric user id or group id of the library the call resolved to. `<filename>` is the attachment's own filename, sanitised, with the attachment key as the fallback. `<tenantId>` is `encodeURIComponent`-encoded as a single path segment, so an id containing a separator still yields a three-segment prefix.

The single-tenant shape predates tenancy and is unchanged by it, so an object stored by an earlier deployment stays at the key its caller was given. Proof rather than memory: before `f9f3526` added the tenant branch, the download built the key from the literal `` `pdfs/${library.type}-${library.id}/${attachmentKey}/${filename}` `` and the page renderer from `` `pdfs/${library.type}-${library.id}/${attachmentKey}/pages` ``; that commit replaced both literals with `objectNamespace(credential)`, whose non-tenant branch returns `pdfs`. The prefix is what makes the tenant shape safe: two tenants that belong to one shared group, download one attachment, produce two distinct objects and neither can read or overwrite the other's. A tenant's key never carries another tenant's prefix, and both tools report the key they stored under.

Held by `apps/mcp/tests/pdf.test.ts` ("tenant object keys") and `apps/mcp/tests/pdf-pages.test.ts` ("tenant page keys"); the single-tenant shape is pinned by the same files' pre-existing `OBJECT_KEY` and `OBJECT_PREFIX` constants, which still assert `pdfs/group-…`.

## The catalogue and the write gates

The catalogue is twenty tools: **eight writes** — `zotero_create_item`, `zotero_update_item`, `zotero_trash_item`, `zotero_restore_item`, `zotero_delete_item`, `zotero_create_collection`, `zotero_update_collection`, `zotero_delete_collection` — and **twelve reads**. The two reads that store a copy in R2, `zotero_download_pdf` and `zotero_pdf_pages`, issue `GET` only against Zotero; the key's write grant never applies to them, because they never reach the write client.

In tenant mode a write needs the tenant's status to be `active`, its `writes_opt_in` set, and the key's `access` to grant `write` on the **target** library. The grant is looked up per target, so a key can write its own library and only read a group. The refusal costs no library request: not even the version read an update would need is issued.

`ZOTERO_WRITE_ENABLED="false"` refuses writes in either mode, but not ahead of this gate. The tenant gate refuses a `read_only` or not-opted-in tenant at request time and never reads the switch (`principal.ts`), so such a caller hears the read-only or opt-in message even where writes are off for the whole deployment. The switch is checked later, inside the tool (`assertWritesEnabled` in `tools.ts`), after the gate and before the key-grant check, and its message names `ZOTERO_WRITE_ENABLED`. Precedence, when more than one applies: read-only, then opt-in, then the deployment switch, then the grant.

The tenant gate decides whether a call is a write from the tool's annotation, `readOnlyHint !== true`, not from the eight-name list. Because the two R2 copy tools honestly declare `readOnlyHint: false` (they do write to this server's storage), the gate treats them as writes too: a tenant that has not opted in, or whose status is `read_only`, cannot download a PDF or render pages at all, and is refused with the write opt-in or read-only message before any Zotero request. Reads that touch only Zotero are unaffected.

## Refusal strings today

| Path                                                | Message                                                                                                                             |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Gate, tenant status `read_only`                     | `Write refused: this account is read-only. Reads still work.` (HTTP 403, no dispatch)                                               |
| Gate, tenant not opted in                           | `Write refused: writes are not enabled for this account.` (HTTP 403, no dispatch)                                                   |
| Tool and write client, access without opt-in        | The same sentence, byte for byte, so a caller cannot tell which layer stopped it                                                    |
| Tool and write client, no grant on the target       | `Write refused: this Zotero key has no write access to your own library. Reads still work.` or `… to group <id>. Reads still work.` |
| Library resolution, tenant mode                     | `Library not available to this account. Libraries you can use: <list>` for every unreachable **or** nonexistent selector            |
| Library resolution, tenant mode, ambiguous selector | `Library "<selector>" is ambiguous (matches …). Libraries you can use: <list>`                                                      |

The library refusal is one string built from the caller's own reachable list, so an id that exists and one that does not are indistinguishable; it meets the plan's attack 4 — one deny string, built from the caller's list, never from Zotero's body. The write refusals are not one string. The gate and the write client emit the opt-in sentence byte for byte, so a caller cannot tell which of those two layers stopped it; the opt-in refusal and the missing-grant refusal, however, are **different sentences**, and the grant one names the target (`your own library` or `group <id>`), so a caller can tell whether the account or the key stopped the write. That difference is where the shipped behaviour **fails** attack 4's requirement as the M1 plan states it — one deny string for library refusals — because the grant refusal is library-scoped and reads differently from the opt-in one, so unifying the two is an open task rather than a wording preference. Single-tenant library resolution keeps its older `No library matches …` wording.

## How the isolation suite proves itself

The suite is `apps/mcp/tests/isolation/` — four files driving the real handler with two tenants, a seeded D1 database and a recording `fetch` stub that fails the test when a request carries a key that is not the calling tenant's — plus the shared fixtures in `apps/mcp/tests/helpers/isolation.ts`. Run it from `apps/mcp` with `bunx vitest run tests/isolation`; the repository gate runs it as part of `bun run check`.

Its guarantee is a **mutation check, not test-first**. The handler API this suite calls existed before the suite was written, so no test was observed failing first. Each guarantee is instead proved by removing its guard once, running the suite, restoring the source, and recording the named tests that died. Each enumerated leak case is one named test; a guarantee that is known to be open rather than held is marked expected-to-fail instead of being dropped or weakened, so the gap is visible and the gate turns red when a fix lands without flipping the marker.

What it proves is this layer's behaviour: a policy refusal sends Zotero nothing (a read-only or not-opted-in refusal sends no request at all; a missing grant sends no library request), and a served call sees only the calling tenant's data. What it cannot prove is Zotero's own answer for a stranger's library id — whether a public group answers `200` to any valid key — which is the live attempt's subject, not the suite's.
