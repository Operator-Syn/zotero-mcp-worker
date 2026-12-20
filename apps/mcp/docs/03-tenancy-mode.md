# Tenant mode: object keys, write gates and the isolation suite

`TENANCY_MODE=off` (the default) runs the single-tenant deployment on the operator's key. `TENANCY_MODE=on` makes every request carry its own tenant: the bearer token identifies the tenant, its stored Zotero key is decrypted for that request only, and a `library` argument resolves against that key's reachable set and nothing else. This page states what differs where a caller or an operator can see it; the binding rules live in `apps/mcp/AGENTS.md` and `packages/core/AGENTS.md`.

## R2 object keys

The two copy tools write to the `PDF_BUCKET` binding under a namespace chosen by the credential's mode (`objectNamespace` in `apps/mcp/src/tools.ts`). The same attachment therefore has two different keys depending on how the request arrived:

| Mode          | Whole file                                                                       | Rendered pages                                                                           |
| ------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Single-tenant | `pdfs/<library type>-<library id>/<attachmentKey>/<filename>`                    | `pdfs/<library type>-<library id>/<attachmentKey>/pages/page-<n>.png`                    |
| Tenant        | `tenants/<tenantId>/pdfs/<library type>-<library id>/<attachmentKey>/<filename>` | `tenants/<tenantId>/pdfs/<library type>-<library id>/<attachmentKey>/pages/page-<n>.png` |

`<library type>` is `user` or `group`, and `<library id>` is the numeric user id or group id of the library the call resolved to. `<filename>` is the attachment's own filename, sanitised, with the attachment key as the fallback. `<tenantId>` is `encodeURIComponent`-encoded as a single path segment, so an id containing a separator still yields a three-segment prefix.

The single-tenant shape is unchanged from before tenancy, so an object stored by an earlier deployment stays at the key its caller was given. The prefix is what makes the tenant shape safe: two tenants that belong to one shared group, download one attachment, produce two distinct objects and neither can read or overwrite the other's. A tenant's key never carries another tenant's prefix, and both tools report the key they stored under.

Held by `apps/mcp/tests/pdf.test.ts` ("tenant object keys") and `apps/mcp/tests/pdf-pages.test.ts` ("tenant page keys"); the single-tenant shape is pinned by the same files' pre-existing cases, which still assert `pdfs/group-…`.

## The catalogue and the write gates

The catalogue is twenty tools: **eight writes** — `zotero_create_item`, `zotero_update_item`, `zotero_trash_item`, `zotero_restore_item`, `zotero_delete_item`, `zotero_create_collection`, `zotero_update_collection`, `zotero_delete_collection` — and **twelve reads**. The two reads that store a copy in R2, `zotero_download_pdf` and `zotero_pdf_pages`, issue `GET` only against Zotero; the key's write grant never applies to them, because they never reach the write client.

In tenant mode a write needs the tenant's status to be `active`, its `writes_opt_in` set, and the key's `access` to grant `write` on the **target** library. The grant is looked up per target, so a key can write its own library and only read a group. The refusal costs no library request: not even the version read an update would need is issued. `ZOTERO_WRITE_ENABLED="false"` refuses every write in either mode, ahead of all of this, with the deployment's own message.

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

The library refusal is one string built from the caller's own reachable list, so an id that exists and one that does not are indistinguishable. The character-for-character rule covers the write-opt-in refusal and the missing-grant refusal only in the sense that each is stable; they are **different sentences**, so a caller can tell whether the account or the key stopped it, and the strings are not unified yet. Single-tenant library resolution keeps its older `No library matches …` wording.

## How the isolation suite proves itself

The suite is `apps/mcp/tests/isolation/` — four files driving the real handler with two tenants, a seeded D1 database and a recording `fetch` stub that fails the test when a request carries a key that is not the calling tenant's — plus the shared fixtures in `apps/mcp/tests/helpers/isolation.ts`. Run it from `apps/mcp` with `bunx vitest run tests/isolation`; the repository gate runs it as part of `bun run check`.

Its guarantee is a **mutation check, not test-first**. The handler API this suite calls existed before the suite was written, so no test was observed failing first. Each guarantee is instead proved by removing its guard once, running the suite, restoring the source, and recording the named tests that died. Each enumerated leak case is one named test; a guarantee that is known to be open rather than held is marked expected-to-fail instead of being dropped or weakened, so the gap is visible and the gate turns red when a fix lands without flipping the marker.

What it proves is this layer's behaviour: a policy refusal sends Zotero nothing (a read-only or not-opted-in refusal sends no request at all; a missing grant sends no library request), and a served call sees only the calling tenant's data. What it cannot prove is Zotero's own answer for a stranger's library id — whether a public group answers `200` to any valid key — which is the live attempt's subject, not the suite's.
