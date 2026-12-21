-- 0021_email_log.sql
-- The send log: one row per message this deployment tried to send (issue #134).
--
-- Every email goes through one function, and that function writes here BEFORE it calls the provider and
-- settles the row after. The row is identifiers and an outcome and nothing else: the tenant, which
-- registered template, the caller's idempotency key, the recipient address, the provider's message id
-- and, for a failure, a short classified reason. There is NO column for a subject, a body or a variable,
-- and no secret of any kind: a log row is never a copy of the mail, because a copy of the mail is a
-- second place customer content lives outside the retention and disconnect paths.
--
--   * `status` is `pending` (claimed, provider not yet answered), `sent` or `failed`. A failed attempt
--     keeps its row, so "never attempted" (no row) and "attempted and failed" (a `failed` row) stay
--     different answers. A row still `pending` long after `created_at` is an attempt whose Worker died
--     between the claim and the answer; the key stays spent, because whether the provider got the
--     message is unknown, and an unknown outcome is not a licence to send twice.
--   * `settled_at` is NULL until the row leaves `pending`.
--   * `id` exists so the writer can settle the row it claimed without re-deriving the key.
--   * There is no foreign key to `tenants`: the log is a record of what was attempted, and it must
--     survive whatever later happens to the tenant row.
--
-- THE UNIQUE INDEX IS THE MUTEX, NOT A CHECK. `(tenant_id, template, idempotency_key)` is what makes a
-- message go to a tenant at most once per key. The writer does not read to see whether the key is free
-- and then insert; it inserts with `ON CONFLICT DO NOTHING RETURNING`, and a returned row means this
-- attempt owns the key while an empty answer means an earlier attempt does. Two retried webhook
-- deliveries that race therefore cannot both send: the database admits exactly one insert, which a
-- read-then-write check cannot promise. The key is unique PER TENANT and PER TEMPLATE, so two tenants
-- may use the same key, and one tenant's welcome does not use up its receipt's key.
--
-- Not idempotent, like the rest: a second application must fail loudly (table exists). Applied to
-- production by hand BEFORE the Worker that writes it is deployed.

CREATE TABLE email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  template TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  provider_message_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);

CREATE UNIQUE INDEX email_log_intent ON email_log(tenant_id, template, idempotency_key);
