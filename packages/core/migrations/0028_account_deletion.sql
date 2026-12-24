-- 0028_account_deletion.sql
-- Self-service account deletion (issue #324): a durable 7-day grace request on the account, a pending flag on
-- Connect sessions, and an audit_events table whose rows can outlive their tenant under an anonymised placeholder.
--
-- `accounts.deletion_requested_at` and `deletion_scheduled_for` are epoch milliseconds. Both are NULL until a
-- signed-in person asks for deletion; `deletion_requested_at` names the request and `deletion_scheduled_for` is
-- exactly seven days later. The partial index is the purge sweep's access path, not a constraint.
--
-- `connect_sessions.pending` marks a session opened by a Google sign-in while the account is inside its grace
-- period. A session that predates the request keeps 0 and `validateConnectSession` refuses it while the account is
-- pending, even if a stale KV copy still exists. Rows written before this migration default to 0.
--
-- `audit_events` is rebuilt because SQLite cannot drop a FOREIGN KEY: the previous table had
-- `tenant_id REFERENCES tenants (id) ON DELETE CASCADE`, which would delete the audit row with the tenant (and
-- refuse an anonymised placeholder). Every column, CHECK and row is kept; only the foreign key is removed. The
-- purge replaces tenant_id, actor_kind and actor_id with the account's `deleted-user-<random>` placeholder before
-- the tenant row is deleted, so history survives without naming the person.
--
-- Not idempotent, like the rest: a second application must fail loudly (duplicate column, table exists).

ALTER TABLE accounts ADD COLUMN deletion_requested_at INTEGER;

ALTER TABLE accounts ADD COLUMN deletion_scheduled_for INTEGER;

CREATE INDEX accounts_deletion_scheduled ON accounts (deletion_scheduled_for) WHERE deletion_requested_at IS NOT NULL;

ALTER TABLE connect_sessions ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;

CREATE TABLE audit_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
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
