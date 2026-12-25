# Object retention: the seven-day promise

The privacy policy states one claim about stored copies:

> Copies of files are deleted 7 days after they were made, including after you disconnect.

`RETENTION_DAYS` in `packages/mcp-core/src/retention.ts` is that promise stated once. Every other
expiry derives from it. The code carries the claim in two places, and the bucket's lifecycle
rule is the backstop behind both.

## The read path

`zotero_download_pdf` and `zotero_pdf_pages` read their cached object before using it
(`readCopy` in `packages/mcp-core/src/retention.ts`). The object's R2 `uploaded` timestamp decides:

- Inside the window, the stored copy is served; Zotero is not asked for the bytes again.
- At or past `uploaded + RETENTION_MS`, the object is deleted and treated as absent, so the
  tool fetches the PDF (and re-renders the page) from Zotero. A missing object is a cache
  miss, not an error.

This makes the promise independent of the bucket's configuration: even with the lifecycle
rule disabled, no tool serves a copy past seven days.

## The page cache

`zotero_pdf_pages` is a read-through cache over the same read path. Each requested page is
looked up under its own key and is reusable when it is unexpired and was rendered at the
requested dpi. A full hit is served from R2 with no Zotero file fetch and no render. A
partial hit downloads the PDF once and asks the renderer for only the missing pages; the
stored pages are neither rendered nor rewritten, and the answer marks each page `(stored)`
or `(rendered)`. The cost of a partial hit is one file download and one render slot,
sized by the missing pages alone. If the download or the render fails the call fails and
the stored pages stay as they were.

## Disconnect

`POST /connect/disconnect` deletes every object under the tenant's own prefix
(`tenants/<tenantId>/pdfs/`) before it deletes the credential row. If the bucket delete
fails, the credential survives and the route answers `502`: the customer keeps a working
account and can retry, rather than being left with orphaned objects and no pointer to them.
A repeated disconnect lists an empty prefix, deletes nothing, and still answers `200`.

## The bucket backstop

The bucket `zotero-mcp-pdfs` (binding `PDF_BUCKET`) carries the lifecycle rule
`copies-expire-7-days`: enabled, all prefixes, expire after 7 days. It lives outside this
repository, so no test can see it; `apps/mcp/tests/retention.test.ts` proves the code, and
the rule must be inspected rather than assumed.

```bash
# Inspect: the rule's name, prefix, action and enabled state.
bunx wrangler r2 bucket lifecycle list zotero-mcp-pdfs

# Re-apply: add the rule with the same number as RETENTION_DAYS.
bunx wrangler r2 bucket lifecycle add zotero-mcp-pdfs copies-expire-7-days --expire-days 7 --force
```

`add` appends a rule; if `copies-expire-7-days` is already present, remove it first with
`bunx wrangler r2 bucket lifecycle remove zotero-mcp-pdfs --name copies-expire-7-days`. An
omitted prefix means all objects, which is what `--force` confirms non-interactively.

If `RETENTION_DAYS` changes, the lifecycle rule changes in the same commit: the code and the
backstop must agree on one number. Retention deliberately has no timer of its
own; the read path and the lifecycle rule already cover every copy, and a timer that only
duplicates them is machinery nobody maintains. The Worker's one `scheduled()` handler is not
this: it closes expired donation invoices (`docs/12-donations.md`, issue #182) and never reads
the bucket.
