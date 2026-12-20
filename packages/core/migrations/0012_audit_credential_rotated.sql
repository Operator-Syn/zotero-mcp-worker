-- 0012_audit_credential_rotated.sql
-- A credential rotation is its own audit action (issue #25, slice two).
--
-- Until now a first key paste and a re-paste over an existing key both wrote
-- `connect`, so a person rotating a key because they think it leaked left no
-- trace that distinguished it from the first connection. `credential_rotated`
-- is that trace. It records that a credential was replaced, never that the key
-- differed: a re-paste of the same key is also a rotation, because this row
-- claims the replacement and the module deliberately does not decrypt or
-- compare the old key.
--
-- SQLite cannot alter a CHECK, so the table is rebuilt the way `0008` rebuilt
-- it: create `audit_events_new` with every column in its existing order, copy
-- every row, drop, rename, recreate the index. Unlike `0008`'s copy, this one
-- carries `event_id` and `amount` too — they exist on the applied table and
-- dropping them would lose donation facts. A row still holding an action
-- outside the widened list makes the copy fail on the new CHECK instead of
-- being silently dropped; check the remote table before applying, as
-- `docs/04-audit.md` says.
--
-- The action list keeps every existing member and adds `credential_rotated`;
-- the `actor_kind`, `field` and account-actor CHECKs are unchanged.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE audit_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('account', 'operator', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('connect', 'credential_rotated', 'disconnect', 'donation_received', 'donation_refunded')),
  field TEXT NOT NULL CHECK (field IN ('credential', 'donation')),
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
