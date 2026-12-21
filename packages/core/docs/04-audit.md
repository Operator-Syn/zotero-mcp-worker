# The audit: what happened to a tenant

`audit_events` (migration `0007_audit_events.sql`, rebuilt with the donation
vocabulary by `0008_donations.sql` and again to add `credential_rotated` by
`0012_audit_credential_rotated.sql`, module `src/audit.ts`) is a record of
tenant-level actions: who did what to which part of a tenant, and when. One row
is `(tenant_id, actor_kind, actor_id, action, field, event_id, amount, at)`,
where `at` is epoch milliseconds passed in by the caller, as in `usage_rate`,
and `event_id`/`amount` carry the donation's own facts and are NULL for every
other action.

## What it records

`apps/mcp/src/connect.ts` writes `connect` when a tenant's first key is stored,
`credential_rotated` when a paste replaces a credential that already exists, and
`disconnect` (after the credential row is deleted), all on field `credential`,
all by an `account` actor whose `actor_id` is the account id as text. Rotation
is its own action because a person who replaces a key they think leaked needs to
find that event afterwards, and it would otherwise be indistinguishable from the
first connection. It records that the credential was replaced, never that the
key differed: a re-paste of the same key is also a rotation, because the module
deliberately does not decrypt or compare the old key.
`apps/mcp/src/donations.ts` writes `donation_received` and `donation_refunded`
on field `donation`, by a `system` actor, with PayPal's event id and money
string. `scripts/tenant-status.mjs` writes `suspended` and `resumed` on field `status`,
by an `operator` actor (issue #149): suspension is an operator action again, for
abuse rather than a lapsed term, and the row is the only record that anyone
stopped an account.

Nothing else is in the vocabulary: the retired `key_rotation` and `term_granted`
actions named states the donation model removed, and the retired `paid_until`
and `permissions` fields had no caller. `resumed`, `suspended` and `status` were
named by `0007`, dropped by the two rebuilds that followed, and brought back by
`0017` — a rebuild keeps only its own list, which is why bringing them back
was a migration and not an edit.

| Column       | Values                                                                                  |
| ------------ | --------------------------------------------------------------------------------------- |
| `actor_kind` | `account`, `operator`, `system`; an `account` actor must carry an `actor_id`            |
| `action`     | `connect`, `credential_rotated`, `disconnect`, `donation_received`, `donation_refunded` |
| `field`      | `credential`, `donation`                                                                |

## Applying a rebuild over existing rows

SQLite cannot alter a CHECK, so `0008_donations.sql` and
`0012_audit_credential_rotated.sql` each create `audit_events_new`, copy every
row, drop, rename, then recreate `audit_events_by_tenant`. The copy uses the new
CHECK: if any row still holds an action the rebuild does not list the `INSERT`
fails, the migration stops, and the row is not silently dropped. Check before
applying:

```sh
bunx wrangler d1 execute zotero-mcp-tenants --remote --command \
  "SELECT action, COUNT(*) AS n FROM audit_events GROUP BY action"
```

A result naming anything outside the values above must be resolved by hand
before the migration is applied; the migration is deliberately not written to
discard history.

## Why the vocabulary is a CHECK

The lists are enforced by the database, not only by TypeScript types, so an
action outside them cannot be stored by any caller, including a future one that
bypasses the repository. That is the point: a library read, a search or an item
title cannot be written down as an "event". `AUDIT_ACTIONS` and `AUDIT_FIELDS`
in `src/audit.ts` repeat the lists for the type system, and
`tests/audit.test.ts` parses the newest rebuild and compares the sets, so adding a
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
