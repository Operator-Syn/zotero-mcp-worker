# The write end-to-end check

`apps/mcp/scripts/verify-write.mjs` is the only check in this repository that changes real records. It creates an item and a collection, reads them back, moves them through every state the write tools offer, and cleans up after itself — but only after being told, twice, that it is allowed to.

Treat it as a rehearsal against live data, not as a unit test.

## Running it

```bash
bun apps/mcp/scripts/verify-write.mjs --allow-write --library user
bun apps/mcp/scripts/verify-write.mjs http://127.0.0.1:8787 --allow-write --library user
bun apps/mcp/scripts/verify-write.mjs --allow-write --allow-group-write --library Thesis_BJY
```

| Flag                         | What it does                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `--allow-write`              | Required. Without it the script refuses to start at all.                                                              |
| `--library <user\|id\|name>` | Required. `user` means the account's own library; anything else is resolved through `zotero_libraries` by id or name. |
| `--allow-group-write`        | Required in addition when the target resolves to a group.                                                             |
| `--purge`                    | Permanently delete this run's leftovers during cleanup instead of trashing them.                                      |
| `--help`                     | Print usage and exit `0`.                                                                                             |

The bearer token comes from `$MCP_AUTH_TOKEN`, then from the `MCP_AUTH_TOKEN` line of `apps/mcp/.dev.vars`. It refuses to run if it cannot reach the health route, because writing blind against an endpoint whose state is unknown is exactly the mistake the flag exists to prevent.

## The refusals

These are passes, not bugs. Each one stops the run with exit code `2` and a message naming what was missing:

- writes are opt-in: `--allow-write` was not passed
- the target library was not named with `--library`
- the health route could not be reached
- the endpoint did not report its own default library, which means an older build
- `zotero_libraries` does not say whether the named target is a personal library or a group
- the named target resolved to a group but `--allow-group-write` was not passed
- the key holds no write permission on the resolved library

The last refusal is the one worth understanding: the script checks the permissions block before writing, so a read-only key is reported as such instead of failing partway through with a `403`.

## What it does

Once the target resolves, **every tool call in the run names that library explicitly**, so the deployment's configured default never decides where a write lands. The flow, in order:

1. The catalogue and the annotations are checked first: every documented read and write tool is listed, every write tool declares `readOnlyHint: false`, and the four behaviour hints are asserted per tool — update and trash are destructive and idempotent, restore is not destructive, create is neither, permanent delete is destructive and not idempotent. Both permanent-delete tools must declare a required `confirm` argument.
2. An item is created and read back by key.
3. It is updated, and the update is confirmed by re-reading rather than by the write returning success.
4. A delete is attempted with a `confirm` that does not match the title, which must be refused, and the item must still be there afterwards.
5. The item is trashed, then checked to be gone from search and to report `deleted: true`.
6. It is restored, checked to be selectable again, and the updated title must have survived the round trip.
7. It is permanently deleted with a matching `confirm`, then checked to be unreadable and unrestorable.
8. The same discipline is applied to a collection: create, list, rename, a refused delete with a mismatched `confirm`, then a successful delete with a matching one.

## Cleanup

A `finally` block runs whatever happened, including a failed check. Leftovers are trashed by default, or permanently deleted with `--purge`. Anything it cannot finish is reported rather than silently left: the message names the item or collection key and the run id, so a leftover can be found and removed by hand.

Two honest notes it prints rather than pretending: when `zotero_get_item` exposes no deleted flag it says the trash state was confirmed by search absence only, and when an item survives a permanent delete it says so as a failure of the tool rather than of the test.

## Reading the result

Lines are `PASS`, `FAIL` or `NOTE`, followed by `All checks passed.` or `N check(s) failed.`

| Exit code | Meaning                   |
| --------- | ------------------------- |
| `0`       | every check passed        |
| `1`       | at least one check failed |
| `2`       | the run refused to start  |

## What it does not prove

It does not prove anything about concurrency. Each run gets its own id — a timestamp plus a random suffix — and every object it creates carries that id as a tag and in its title, so two runs will not collide on names and any leftover is identifiable. But nothing here runs two writers at once, and a check that depends on an item being absent from search would still be confused by a second run working in the same library. It does not exercise the PDF tools or the R2 bucket either. And a group run changes records other people share: name the group deliberately, and never make it the default target of a script or a deployment.
