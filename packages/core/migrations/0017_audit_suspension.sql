-- 0017_audit_suspension.sql
-- Suspending and resuming a tenant are audit actions, and `status` is an audit field (issue #149).
--
-- `0007` named `suspended` and `resumed`; `0008` rebuilt the table for donations keeping every member it
-- was written with, `0012` rebuilt it again for `credential_rotated`. SQLite keeps only the newest
-- CHECK, and 0012's does not carry either action nor the `status` field -- so an operator suspension had
-- nowhere to be recorded, and a batch that changed the status and wrote the row failed whole.
--
-- This is 0012's rebuild one widening on: every existing action kept, `suspended` and `resumed` added;
-- `credential` and `donation` kept, `status` added. Columns, order, the account-actor CHECK and the
-- index are unchanged, and every row is copied, so a row holding an action outside the widened list
-- fails the copy instead of vanishing.
--
-- No `suspended` row exists yet: `scripts/tenant-status.mjs` is the only writer and it refuses a
-- database without this migration, because its batch simply fails. Check the remote table before
-- applying, as `docs/04-audit.md` says.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE audit_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('account', 'operator', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('connect', 'credential_rotated', 'disconnect', 'donation_received', 'donation_refunded', 'suspended', 'resumed')),
  field TEXT NOT NULL CHECK (field IN ('credential', 'donation', 'status')),
  event_id TEXT,
  amount TEXT,
  at INTEGER NOT NULL,
  CHECK (actor_id IS NOT NULL OR actor_kind <> 'account')
);

INSERT INTO audit_events_new (id, tenant_id, actor_kind, actor_id, action, field, event_id, amount, at)
  SELECT id, tenant_id, actor_kind, actor_id, action, field, event_id, amount, at FROM audit_events;

DROP TABLE audit_events;

ALTER TABLE audit_events_new RENAME TO audit_events;

CREATE INDEX audit_events_by_tenant ON audit_events (tenant_id, at);
