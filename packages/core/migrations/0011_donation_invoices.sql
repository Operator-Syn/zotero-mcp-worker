-- The invoices this service sent from a signed-in session (issue #72).
--
-- The webhook's grant is keyed by PayPal's event id (`0008_donations.sql`); this
-- table is the sending side's own record, so a double-click cannot become two
-- invoices mailed to the same person. A row is inserted only after PayPal
-- confirms the send, so a crash between the two leaves an invoice PayPal knows
-- and this table does not — the safe direction, because the payer received it.
--
-- `invoice_id` is PayPal's id, parsed from the create response's bare `self`
-- link; PayPal assigns it, so there is nothing to generate here. `tenant_id`
-- names whose boost the webhook will extend, and `amount` is the decimal string
-- exactly as sent, never a float.
--
-- `status` starts `pending` and is the resume window's filter. The webhook does
-- not write this table in this slice: a later one marks `paid` from the paid
-- event, with a test that owns the transition. `cancelled` is the other end a
-- pending invoice can reach if PayPal expires it.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE donation_invoices (
  invoice_id TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  amount     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled'))
);

CREATE INDEX donation_invoices_tenant ON donation_invoices (tenant_id, created_at DESC);
