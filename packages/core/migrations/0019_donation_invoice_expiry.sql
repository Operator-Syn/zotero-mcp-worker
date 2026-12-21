-- 0019_donation_invoice_expiry.sql
-- An invoice row says when its checkout link stops being offered (issue #182).
--
-- Nothing ended an unpaid invoice: `pending` was written at creation and moved only when a PayPal
-- delivery arrived, so an abandoned attempt read "Waiting at PayPal" for ever. This adds the instant
-- it ends:
--
--   * `expires_at` INTEGER, epoch milliseconds. NULL for every row that is not waiting on a payer
--     (`paid`, `reversed`, `cancelled`): an expiry only means something for an unpaid invoice.
--   * Rows already `pending` are backfilled with `created_at + 86400000`, the same 24 hours
--     `DONATION_INVOICE_TTL_MS` gives a new invoice, so the first sweep after this ships closes the
--     attempts that were abandoned before it did.
--
-- This is an ALTER TABLE ... ADD COLUMN and not 0018's rebuild, because nothing here needs a rebuild:
-- the column is nullable with no default, no CHECK changes (`cancelled` is already in the vocabulary),
-- and SQLite adds such a column in place, keeping every row, the primary key and the
-- `donation_invoices_tenant` index. A rebuild would copy the table for no gain.
--
-- A `pending` row with a NULL `expires_at` cannot exist after this runs, and the resume lookup and the
-- sweep both compare with `expires_at`, so a NULL never matches either: the safe direction.
--
-- Not idempotent, like the rest: a second application must fail loudly (duplicate column).

ALTER TABLE donation_invoices ADD COLUMN expires_at INTEGER;

UPDATE donation_invoices SET expires_at = created_at + 86400000 WHERE status = 'pending';
