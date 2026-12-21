-- 0020_donation_idempotency_key.sql
-- An invoice row names the intent that made it (issue #165).
--
-- `POST /connect/donate` used to decide whether a request was a retry by guessing: the same tenant, the
-- same amount, inside fifteen minutes. That is not idempotency, because idempotency is a property of an
-- intent and only the client knows which presses are one. The client now mints a key per press
-- (`crypto.randomUUID()`) and sends it; this column is where the row remembers it.
--
--   * `idempotency_key` TEXT, nullable, no default. The route validates the shape before it gets here; the
--     database does not repeat that rule.
--   * The unique index is on `(tenant_id, idempotency_key)`, so the key is unique PER TENANT: two tenants
--     may hold the same key, and one tenant may not hold it twice. Two simultaneous requests carrying one
--     key both miss the lookup and both try to reserve a place, and this index is what refuses the second,
--     which is what makes the route idempotent under a double-click and not only under a polite retry.
--
-- The index is PARTIAL (`WHERE idempotency_key IS NOT NULL`) on purpose. Every row that exists today was
-- written without a key and keeps NULL, and a historical row has no intent to be unique about; the partial
-- index says so in the schema instead of leaving it to the fact that SQLite treats NULLs as distinct in a
-- plain unique index. It also keeps the index the size of the keyed rows, not of the whole ledger.
--
-- This is an ALTER TABLE ... ADD COLUMN and not 0018's rebuild: the column is nullable with no default and
-- no CHECK changes, so SQLite adds it in place and keeps every row, the primary key and the
-- `donation_invoices_tenant` index.
--
-- Not idempotent, like the rest: a second application must fail loudly (duplicate column). Applied to
-- production by hand BEFORE the Worker that writes `idempotency_key` is deployed.

ALTER TABLE donation_invoices ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX donation_invoices_tenant_intent ON donation_invoices(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
