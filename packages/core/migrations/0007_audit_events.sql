-- 0007_audit_events.sql
-- The audit of tenant-level actions (issue #25).
--
-- One row per action a person or the operator took on a tenant: connecting a
-- key, disconnecting it, and the actions the later slices add. It records that
-- something happened, to which field, by whom and when. It never records what
-- is in a library, and the vocabulary below is why that cannot happen by
-- accident: `action` and `field` are CHECK lists, so a value outside them is
-- refused by the database itself and a library read cannot be written down as
-- an event. `src/audit.ts` carries the same two lists and a test pins them to
-- these ones.
--
-- The vocabulary is wider than what is built today. `key_rotation`,
-- `term_granted`, `resumed` and `suspended` are named now so the later slices
-- (term_granted needs `paid_until` from another migration; suspension is issue
-- #27) add code, not a schema change to a table that already holds history.
--
-- `actor_id` is the account id as text for an `account` actor and may be NULL
-- for an operator or the system; the last CHECK refuses an account actor with
-- no id. `at` is epoch milliseconds, passed in by the caller, like
-- usage_rate.updated_at.
--
-- Rows go with their tenant (ON DELETE CASCADE). Disconnect keeps the tenant
-- row, so its history stays.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('account', 'operator', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('connect', 'disconnect', 'key_rotation', 'term_granted', 'resumed', 'suspended')),
  field TEXT NOT NULL CHECK (field IN ('credential', 'status', 'paid_until', 'permissions')),
  at INTEGER NOT NULL,
  CHECK (actor_id IS NOT NULL OR actor_kind <> 'account')
);

CREATE INDEX audit_events_by_tenant ON audit_events (tenant_id, at);
