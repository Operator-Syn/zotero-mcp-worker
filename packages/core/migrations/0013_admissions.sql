-- 0013_admissions.sql
-- Beta admission: the operator's allow-list, one tenant at a time (issue #30).
--
-- Before this file a tenant was created by first sign-in (`ensureTenant` in
-- `apps/mcp/src/connect.ts`), so anyone with a Google account could paste a key
-- and use the product. The row here is the operator's decision instead: a
-- tenant without one signs in and uses nothing.
--
-- Admission is not a term and not a payment. The donation model replaced
-- prepaid terms, so nothing here expires, nothing is granted and there is no
-- `paid_until`: a row says "this account is in the beta", and deleting it is a
-- separate decision no route makes.
--
-- `admitted_at` is epoch milliseconds like every other instant in this schema.
-- `admitted_by` is an operator label, not a credential, and never a secret.
--
-- The backfill is the migration's first obligation: every tenant that already
-- exists was operating before this gate, and `acct_1` is the operator's own
-- account. Locking the operator out of their own beta is the first bug this
-- would ship. The instant is a fixed literal rather than `strftime('now')`,
-- because a constant is the same value in SQLite and D1 and in a rebuilt test
-- schema; it is 2026-01-01T00:00:00Z.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE tenant_admissions (
  tenant_id  TEXT PRIMARY KEY,
  admitted_at INTEGER NOT NULL,
  admitted_by TEXT NOT NULL,
  note        TEXT
);

CREATE INDEX tenant_admissions_by_time ON tenant_admissions (admitted_at DESC);

INSERT INTO tenant_admissions (tenant_id, admitted_at, admitted_by, note)
  SELECT id, 1767225600000, 'backfill', 'tenant that existed before admission' FROM tenants;
