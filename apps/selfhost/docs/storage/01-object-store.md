# The object store

`zotero_download_pdf` and `zotero_pdf_pages` keep copies in an `ObjectStore` (`packages/mcp-core/src/env.ts`). On the hosted Worker that is an R2 bucket; here it is `DirectoryObjectStore` in `src/object-store.ts`, over `STORE_DIR`.

## Layout

```
STORE_DIR/
  objects/<first two hex digits>/<sha-256 of the key>   one file per object
  tmp/                                                    staging for writes
```

A file is `EISOBJ01`, a 4-byte header length, a JSON header (`key`, `size`, `uploaded`, content type, custom metadata) and then the bytes. The files are not PDFs you can open directly; the tools return them.

## Why keys never become paths

Keys come from Zotero filenames the core has only lightly cleaned (`objectFilename` strips separators and leading dots and cuts at 120 characters, which in UTF-8 can be 360 bytes, more than a filesystem allows in one name). Instead of sanitising text into a path, the store hashes the key. `../../etc/passwd`, `/abs`, backslashes, NUL and `..` are all just strings to hash; there is no path to traverse. The key travels inside the file and is checked on every read, so a hash collision cannot return another key's object.

Symlinks: the layout is fixed, so only two places could hold a link. A shard directory that is not a real directory is refused (`put` and `get` throw rather than follow it), `objects/` and `tmp/` must be real directories when the store opens, and every file is opened with `O_NOFOLLOW`, so a link planted where an object belongs reads as "no such object" and is replaced, not followed, by the next write (`rename` replaces the link itself). Directory listing skips links. The directory belongs to the operator: someone who can already write inside it is outside the threat model.

## Writes and listing

- `put` writes the whole file to `tmp/` with `O_EXCL`, syncs it, and renames it into place. A reader sees the old object or the new one, never half of either, and `uploaded` is stamped by the store in the same file.
- `list` matches R2 as the core uses it: string prefix (not directory), UTF-8 key order, `limit` capped at 1000, `truncated` and an opaque key-based `cursor`, so a caller that deletes each page it receives (`deleteTenantCopies`) does not skip any. It scans every header, which is fine for the few hundred copies one person keeps.
- `head` and `get` answer `null` for a missing key, including one deleted between the two. `delete` takes one key or many and ignores a missing one.

## Retention

`RETENTION_DAYS` (7) belongs to `packages/mcp-core/src/retention.ts` and is not repeated here. Two things enforce it:

1. The core's `readCopy` deletes an expired copy it meets on a read, using the store's `uploaded`.
2. The sweep, `sweepExpired` on the store scheduled by `src/sweep.ts`: at start and then every hour it deletes everything the core's `isExpired` calls expired (at the boundary an object is expired), anything unreadable, and staging files over an hour old. A copy nobody reads again still goes.

A clock moved backwards delays deletion; moved forwards, it deletes early. Both are the host's clock, the same trust the hosted bucket places in R2's.
