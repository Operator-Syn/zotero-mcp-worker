-- 0018_donation_invoices_currency_and_state.sql
-- An invoice row names its currency, says when it cleared, and can say PayPal reversed it (issues #161, #166).
--
-- `0011` made `donation_invoices` with an amount and no currency (USD only by implication) and a
-- status that could not say a payment had been taken back. Three changes, in one rebuild because
-- SQLite cannot alter a CHECK:
--
--   * `currency` TEXT NOT NULL DEFAULT 'USD': every existing row was charged in dollars, so the
--     default keeps them true rather than guessing. A later rail writes its own code.
--   * `paid_at` INTEGER, epoch milliseconds, NULL until the paid delivery clears the invoice. Rows
--     already `paid` have no recorded instant and keep NULL; nothing invents one.
--   * `status` widens to `reversed`: PayPal took the payment back (a dispute, a chargeback, or a
--     refund made on PayPal's side). Only the webhook writes it, and only from `paid`.
--
-- This is 0017's rebuild pattern: every column kept in its place, every row copied (a row holding a
-- status outside the widened list fails the copy instead of vanishing), the index recreated. No
-- FOREIGN KEY is added, because the old table has none.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE donation_invoices_new (
  invoice_id TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  amount     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'reversed', 'cancelled')),
  currency   TEXT NOT NULL DEFAULT 'USD',
  paid_at    INTEGER
);

INSERT INTO donation_invoices_new (invoice_id, tenant_id, amount, created_at, status)
  SELECT invoice_id, tenant_id, amount, created_at, status FROM donation_invoices;

DROP TABLE donation_invoices;

ALTER TABLE donation_invoices_new RENAME TO donation_invoices;

CREATE INDEX donation_invoices_tenant ON donation_invoices (tenant_id, created_at DESC);
