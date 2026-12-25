# The interface a host must provide

A host is an app that serves the core over HTTP: `apps/mcp` today, a self-hosted Bun server next. The core is called as a function, so the whole contract is three arguments to `handleMcpPost(request, env, access?, host?)`, and the same `env` and `host` reach each tool's `run`. All of it is typed in `src/env.ts`.

## `McpCoreEnv`

| Field                                      | Required | Meaning                                                                                                                        |
| ------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `ZOTERO_API_KEY`                           | yes      | The key of the single-tenant path. A request that passes its own `ZoteroAccess` does not use it.                               |
| `PDF_BUCKET`                               | yes      | An `ObjectStore`. See below.                                                                                                   |
| `ZOTERO_LIBRARY_TYPE`, `ZOTERO_LIBRARY_ID` | no       | The default library when a call names none: `group` or `user`, and its numeric id. A bad value fails the call with the reason. |
| `ZOTERO_USER_ID`                           | no       | The account's own id for a `user` default.                                                                                     |
| `ZOTERO_WRITE_ENABLED`                     | no       | `"false"` switches the eight write tools off. Absent or anything else leaves them on.                                          |
| `ZOTERO_MAX_CONCURRENCY`                   | no       | Parallel upstream writes. Absent or invalid falls back to the core's default.                                                  |
| `DEFAULT_STYLE`                            | no       | Citation style when a call names none.                                                                                         |
| `RENDER_URL`, `RENDER_TOKEN`               | no       | The page renderer. Both are needed for `zotero_pdf_pages`; with either missing it answers that rendering is not configured.    |

The core reads these and no other variable. A Bun host builds the object from its own configuration; a Worker passes its `Env`, which satisfies the interface structurally.

## `ObjectStore`

The subset of an R2 bucket the core calls, so a Worker passes `env.PDF_BUCKET` unchanged and a Bun host implements it over a directory.

| Method                          | Contract the core depends on                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `head(key)`                     | The object's metadata or `null`. `uploaded` is when the store accepted it: retention is measured from that and nothing a caller writes. |
| `get(key)`                      | The object with `arrayBuffer()`, or `null`. A key deleted between `head` and `get` is `null`, not an error.                             |
| `put(key, bytes, opts?)`        | Stores the bytes with `httpMetadata.contentType` and `customMetadata` (string to string). The core reads the object back with `head`.   |
| `delete(keys)`                  | One key or an array. Deleting a missing key is not an error.                                                                            |
| `list({prefix, cursor, limit})` | `{ objects: [{ key }], truncated, cursor? }`, in pages. Used only to delete a namespace.                                                |

A host must enforce retention itself as a backstop, by a lifecycle rule or a sweep, at the same `RETENTION_DAYS` the core exports. The core deletes an expired copy it meets on a read; it does not scan.

## `McpHost`

Optional. A host that passes none gets a core that works.

| Hook                 | Called                                                                                | Returns                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createDownloadLink` | By `zotero_download_pdf`, for a `tenant`-mode request only, after the copy is stored. | `{ url, validMinutes }`, or `null` when no link can be made. It must not throw; a missing link never fails the download.                                                             |
| `renewLease`         | Before each `tools/call` entry in a batch, by a host that reserves render leases.     | `true` while the leases are still held; `false` when one was already reclaimed, or a throw when it cannot be refreshed. Either fails the current and remaining batch entries closed. |
| `pacingNote`         | Not a call but a string, read by `tools/list`, `server/discover` and `initialize`.    | A sentence about the host's own limits (what a call costs, how fast it refills). Optional; see below.                                                                                |

`renewLease` is a host's keepalive for a render admission it holds. The core calls it before every `tools/call` entry in a batch (not for other methods), sequentially, so a long batch of renders keeps its lease past its TTL. A `false` return or a thrown failure is fail-closed: the core dispatches no further entries and refuses the current and remaining ones with JSON-RPC `-32000`, HTTP `503`, `code: "render_concurrency"` and `Retry-After: 1`. The hosted Worker supplies it through this hook; a self-hosted host omits it and gets no renewal.

### `pacingNote`

The core describes what its tools do (batch keys, `start` offsets, the notes and annotations filters) and says nothing about any deployment's limits, because it has none. A host that meters its callers writes that sentence itself and supplies it here; a host that does not meter, which is every self-hosted server, supplies nothing and its clients read nothing about pacing.

When it is set, the core appends it, after one space, to the description of the three tools whose cost it changes (`zotero_search`, `zotero_list_children`, `zotero_get_annotations`) and to the server instructions. It reaches the client whichever way it asks: the `tools/list` catalogue, the modern `server/discover`, and the legacy `initialize`. The note is trimmed and cut at 1,000 characters; an empty or blank one counts as none. It must be plain text and must not depend on the request, since `tools/list` and `server/discover` are cacheable (`cacheScope: private`, five minutes for the list and an hour for discover).

The hosted Worker supplies it on its tenant paths only (the hand-provisioned token and the OAuth bearer) and not on the deployment credential, which is not metered; its wording lives in `apps/mcp/src/pacing.ts`.

## `ZoteroAccess`

The per-request credential. `mode: 'tenant'` carries the key, the tenant id and what the key can reach, and library resolution then uses that reach and nothing else; `mode: 'single-tenant'` is what the core builds from `env` when none is passed. A self-hosted server with one key passes none.

## What the host owns

Authentication of the caller, the HTTP route (`POST` to `handleMcpPost`, `GET` to `methodNotAllowed`), the object store's lifecycle, any quota, and any URL it hands out. `docs/boundary/01-what-stays-out.md` lists them.
