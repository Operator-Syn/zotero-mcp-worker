-- 0008_donations.sql
-- The donation record (issue #64) and the audit vocabulary the donation model
-- actually uses (the repair half of #25).
--
-- `donation_events` is the idempotency record for PayPal webhook deliveries,
-- keyed by PayPal's own `webhook_event.id`. The row is inserted *before* the
-- boost is extended, so a crash between the two cannot grant a second boost on
-- a retry; a delivery whose id is already present is a replay and does nothing
-- else. `outcome` is NULL between the insert and the side effect, then one of
-- `granted`, `refused:<reason>` or `ignored:<reason>`; the CHECK keeps the
-- three shapes honest. `tenant_id` is nullable because a verified delivery may
-- name no tenant; the row survives the tenant's deletion as a payment record.
--
-- The audit rebuild replaces the speculative vocabulary from 0007 with the
-- four actions and two fields that have a caller: connect/disconnect on
-- `credential`, donation_received/donation_refunded on `donation`. The old list
-- named states the donation model removed and the retired fields are gone with
-- it. SQLite cannot alter a CHECK, so the table is rebuilt: create, copy, drop,
-- rename, recreate the index. A row still holding a retired action makes the
-- copy fail on the new CHECK instead of being silently dropped; check the
-- remote table before applying, as `docs/04-audit.md` says.
--
-- `event_id` and `amount` are the donation's own facts on its audit row. They
-- are NULL for connect/disconnect, and the amount is PayPal's money string, not
-- a float.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE donation_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  tenant_id TEXT REFERENCES tenants (id) ON DELETE SET NULL,
  amount TEXT,
  received_at INTEGER NOT NULL,
  outcome TEXT,
  CHECK (outcome IS NULL OR outcome = 'granted' OR outcome LIKE 'refused:%' OR outcome LIKE 'ignored:%')
);

CREATE INDEX donation_events_by_tenant ON donation_events (tenant_id, received_at);

CREATE TABLE audit_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('account', 'operator', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('connect', 'disconnect', 'donation_received', 'donation_refunded')),
  field TEXT NOT NULL CHECK (field IN ('credential', 'donation')),
  event_id TEXT,
  amount TEXT,
  at INTEGER NOT NULL,
  CHECK (actor_id IS NOT NULL OR actor_kind <> 'account')
);

INSERT INTO audit_events_new (id, tenant_id, actor_kind, actor_id, action, field, at)
  SELECT id, tenant_id, actor_kind, actor_id, action, field, at FROM audit_events;

DROP TABLE audit_events;

ALTER TABLE audit_events_new RENAME TO audit_events;

CREATE INDEX audit_events_by_tenant ON audit_events (tenant_id, at);
