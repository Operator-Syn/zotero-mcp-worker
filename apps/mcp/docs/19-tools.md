# The tool reference

Twenty tools: twelve read, eight write. Every tool takes one optional `library` argument, so the library is chosen per call instead of being fixed at deploy time.

## Read

| Tool                     | What it does                                                                                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zotero_libraries`       | List every library the key can reach: the account's own first, then each group, with id, name and the key's permissions                                                                                                                               |
| `zotero_search`          | Search titles, creators and years (or full text with `qmode: everything`); returns `KEY \| Author (Year) \| Title \| type` lines, the total, and the `start` of the next page; `tag` also matches child notes; `hasNotes` and `hasAnnotations` filter |
| `zotero_get_item`        | Full record: creators, venue, DOI, abstract, tags, collections, attachments, in-text citation                                                                                                                                                         |
| `zotero_list_children`   | Child items of one item (`itemKey`) or of up to 25 (`itemKeys`): attachments by key, filename, type and link mode; notes by key plus the first 200 characters of text                                                                                 |
| `zotero_get_note`        | A note's full text: readable plain text by default (`format: text`), or the stored HTML untouched (`format: html`)                                                                                                                                    |
| `zotero_get_annotations` | A PDF attachment's (`attachmentKey`) or up to 25 attachments' (`attachmentKeys`) highlights and page notes: type, colour, page label and index, quoted text and comment                                                                               |
| `zotero_download_pdf`    | Store a copy of a PDF attachment in the server's own R2 bucket; returns the object key and size; `inline` also attaches a PDF up to 8 MB                                                                                                              |
| `zotero_pdf_pages`       | Render up to 5 pages of a PDF attachment to PNGs in the server's R2 bucket; `inline` attaches the pages as images                                                                                                                                     |
| `zotero_citation`        | Render bibliography entries and in-text citations in any CSL style, from the records                                                                                                                                                                  |
| `zotero_fulltext`        | Read Zotero's indexed PDF text: the whole text by default, or a window via `maxChars`/`offset`                                                                                                                                                        |
| `zotero_collections`     | List collections with keys and item counts                                                                                                                                                                                                            |
| `zotero_tags`            | List tags with item counts, most used first                                                                                                                                                                                                           |

Every tool that takes one Zotero key accepts it under any of `key`, `itemKey`, `attachmentKey` or `noteKey`, whichever name that tool's schema uses. The schemas keep the precise name — a key addressing an attachment is still called `attachmentKey` — but a caller that has just used another tool is not punished for reaching for the name it typed a moment ago.

Reads issue `GET` only. Ten of the twelve read tools are annotated `readOnlyHint: true`; the two that store a copy in the server's own R2 bucket (`zotero_download_pdf`, `zotero_pdf_pages`) declare `readOnlyHint: false` with `destructiveHint: false` and `idempotentHint: true`, because they do write to this Worker's storage even though nothing in Zotero changes. Calling a write a read would tell a client that gates confirmations on the hint that no confirmation is needed.

### Batched reads, offsets and filters (issue #363)

`zotero_list_children` takes `itemKeys` and `zotero_get_annotations` takes `attachmentKeys`: 1 to 25 keys in one call, instead of the single `itemKey` / `attachmentKey` (one form or the other, never both). The single form answers exactly as it always did. A batched answer is a count line, one `== KEY ==` block per key in the order given, and then any keys left out for size (the answer stops at about 24,000 characters, and a single key's block at about 8,000): each is named, with the instruction to ask for just those again. A key that fails is reported in its own block (`== KEY == FAILED: ...`) beside the ones that worked; the call is an error only when every key failed. A repeated key is fetched once, and the answer says how many repeats it ignored. A list over 25, an empty list, a non-string entry, a key that is not eight letters or digits, and both forms at once are refused before any request. At most four requests are in flight at once.

`zotero_search` takes `start`, Zotero's own offset. Every result states the total Zotero reported and, when more remain, the offset of the next page; the last page says so. The `tag` filter matches a tag on the item itself or on one of its child notes, attachments or annotations and lists the item, which is how `zotero_tags` counts it: Zotero's `/items/top?tag=` filters only the tags a top-level item carries itself, so a tag that sat only on a child note counted in `zotero_tags` and found nothing in `zotero_search`. A tag search therefore asks `/items` and walks each match to its item with `itemKey` lookups (one lookup per level for a whole page, at most two levels), and applies `itemType` to the items found. The total it reports is the number of items carrying the tag, children included. Zotero's own tag syntax applies: `a || b` is either tag, and `itemType` takes `a || b` and `-x` too (applied to the items found, since a child is never of the item's type). A negated tag (`-foo`, or any alternative that starts with `-`) is not widened: asked of every item, each note without the tag would match and resolve to its parent, so it keeps asking `/items/top` and means items whose own tags lack it, as before, with a line in the answer saying so. `\-foo` is a tag that really starts with a hyphen and is resolved like any positive tag.

`hasNotes: true` keeps items that have a child note and `hasAnnotations: true` items whose PDF attachments carry an annotation (both: both). They are answered from library-wide `itemType=note` and `itemType=annotation` queries in pages of 100 (five pages each, 500 notes and 500 annotations), the annotated attachments traced to their items in lookups of 50 (four, 200 attachments), and then up to four search pages of 50 filtered against those sets, so no request is made per item. When a scan reaches its bound the answer says it was cut short and that matches may be missing; an item that has a note beyond the scan is not listed. `false` or omitted does not filter. The next offset resumes after the last item shown.

### Zotero's own limits

A read that gets a `429` or a `503` is retried at most twice: it waits the `Retry-After` Zotero sent, or backs off one and then two seconds when there is none, never more than ten seconds for one wait or fifteen in all. A wait larger than that is not slept on; the call fails at once and the error says what Zotero asked for, for example `Zotero API 429 on GET /items/:key/children: the rate limit was exceeded. Zotero asked for a wait of 45 seconds before the next request; this call retried 0 times.` A `Backoff` header holds the next read from the same credential for that many seconds (at most ten). Reads for one credential run at most four at a time, which is Zotero's own guidance. Writes keep their own retry in `zsend`.

### PDF copies

`zotero_download_pdf` keys the whole file `pdfs/<library type>-<library id>/<attachmentKey>/<filename>`. It refuses a linked (not imported) file, a non-PDF, bytes over 50 MB, a missing file (`404`) and a key without file read access (`403`), each with its own message, and it reports the stored size rather than returning the bytes.

### Page renders

`zotero_pdf_pages` posts that same PDF to a separate renderer service and stores each rendered page under `pdfs/<library type>-<library id>/<attachmentKey>/pages/page-<n>.png`, reporting one line per page with the object key, the stored byte size and the pixel dimensions.

It renders at most 5 pages per call (`pages` is `first` by default, or a comma-separated 1-based list such as `1,3,5`) at 120 dpi by default and 150 at most. It refuses a longer list, a higher dpi and a non-PDF attachment before the renderer is contacted, and it tells apart a renderer that is down (rendering unavailable, `zotero_download_pdf` still works), a token the renderer rejects (a deployment problem) and the renderer's own refusal of the request.

Pass `inline: true` for **one** page to receive the PNG as an image content block the model can actually look at. The R2 copy is still written, so the key stays usable, and a multi-page request with `inline` is refused before anything is fetched.

### Full text

`zotero_fulltext` reads Zotero's stored index rather than re-parsing the PDF, and returns the **whole** text by default — a caller asking for a paper gets a paper, not a slice. `maxChars` takes a shorter window and `offset` chooses where it starts; only a document past 200,000 characters is cut, and that cut states the exact offset that continues it. An offset past the end is refused rather than answered with an empty success.

## Choosing a library

Every tool takes one optional `library` argument — all twenty, read and write — so the library is chosen per call instead of being fixed at deploy time:

| `library`                               | Target                                                                                                                |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| omitted                                 | the deployment default (`ZOTERO_LIBRARY_TYPE`/`ZOTERO_LIBRARY_ID`), or the account's own library when those are unset |
| `user`, `me`, `mine`, or the account id | the account's own library                                                                                             |
| a numeric id                            | the group with that id                                                                                                |
| a group name                            | that group, matched case-insensitively (an exact name first, then a unique substring)                                 |

Call `zotero_libraries` first: it is the only trustworthy list of what the key can reach, and it reports the permissions the key holds on each library. A name that matches nothing is refused with the available list rather than guessed at, and no tool quietly falls back to a different library. `ZOTERO_USER_ID` is only needed when the account id cannot be discovered from the key.

## Write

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

## Write rules

**Trash is the default removal.** `zotero_trash_item` sets `deleted: 1` and `zotero_restore_item` sets it back to `0`; trashed items are listed by `/items/trash`.

**Permanent delete requires `confirm`.** `zotero_delete_item` takes a `confirm` argument that must exactly equal the comma-joined key list, and `zotero_delete_collection` takes the key. Anything else is refused. There is no undo: `DELETE /items/<key>` removes the item from the library, from `?includeTrashed=1` and from `/items/trash` alike.

**Every modifying request is versioned.** Updates send `If-Unmodified-Since-Version`. Omitting it would be `428` and a stale version is `412`, so a concurrent edit cannot be silently clobbered — the write client re-reads the object and retries once, bounded.

**Writes can be turned off.** Set `ZOTERO_WRITE_ENABLED="false"` and the Worker is read-only again: the twelve read tools keep working and every write tool refuses. That switch is global — no `library` argument can narrow it — and it is the supported setting whenever the key reaches a library whose records you would not want changed.

**Annotations mark what is destructive.** See the table above; a permanent delete is distinguishable from a trash without reading the description.
