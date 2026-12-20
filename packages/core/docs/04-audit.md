# The audit: what happened to a tenant

`audit_events` (migration `0007_audit_events.sql`, module `src/audit.ts`) is a
record of tenant-level actions: who did what to which part of a tenant, and
when. One row is `(tenant_id, actor_kind, actor_id, action, field, at)`, where
`at` is epoch milliseconds passed in by the caller, as in `usage_rate`.

## What it records

Two actions exist today and are written by `apps/mcp/src/connect.ts`: `connect`
(after the credential is stored) and `disconnect` (after the credential row is
deleted), both on field `credential`, both by an `account` actor whose
`actor_id` is the account id as text. The vocabulary also names
`key_rotation`, `term_granted`, `resumed` and `suspended`, and the fields
`status`, `paid_until` and `permissions`, so the later slices (a paid term needs
`paid_until` from another migration; suspension is issue #27) add code and not a
schema change to a table that already holds history.

| Column       | Values                                                                          |
| ------------ | ------------------------------------------------------------------------------- |
| `actor_kind` | `account`, `operator`, `system`; an `account` actor must carry an `actor_id`    |
| `action`     | `connect`, `disconnect`, `key_rotation`, `term_granted`, `resumed`, `suspended` |
| `field`      | `credential`, `status`, `paid_until`, `permissions`                             |

## Why the vocabulary is a CHECK

The lists are enforced by the database, not only by TypeScript types, so an
action outside them cannot be stored by any caller, including a future one that
bypasses the repository. That is the point: a library read, a search or an item
title cannot be written down as an "event". `AUDIT_ACTIONS` and `AUDIT_FIELDS`
in `src/audit.ts` repeat the lists for the type system, and
`tests/audit.test.ts` parses the migration and compares the sets, so adding a
value in one place and not the other fails the suite. Widening the vocabulary is
a new numbered migration, because the CHECK of an applied table cannot be
edited in place.

## What must never be recorded

Library contents: titles, notes, search text, item keys, file names, PDF text.
They would be a second copy of the customer's data outside the tenancy gate,
and outside the retention rule and the disconnect path that delete the first
copy. The audit says that something happened to a tenant; it never says what the
tenant's library holds. The negative test in `apps/mcp/tests/audit.test.ts` runs
a real `zotero_search` through `/mcp` and asserts the table is still empty.

## Failure

A failed audit write is logged with `console.error` and does not fail or change
the customer's request: the connect or disconnect has already happened, and
refusing the response would not undo it. The cost is a possible gap in the
audit, visible in the logs, rather than a customer told their key was not
stored when it was.

Rows are removed with their tenant (`ON DELETE CASCADE`). Disconnect keeps the
tenant row, so the history survives a disconnect.
