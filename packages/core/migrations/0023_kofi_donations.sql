-- 0023_kofi_donations.sql
-- One row per Ko-fi payment the webhook was told about: the record that decides who owns a delivery, and
-- what became of it (issue #278).
--
-- Ko-fi posts a payment to the Worker and retries until the Worker answers 200, with the same transaction
-- id every time. This table is what makes a retry free: the first delivery inserts the row, and every
-- later one finds it. It is also the only record of a payment that minted nothing (a membership, a shop
-- order, another currency, an amount under the floor, no email), so the operator can still see it.
--
--   * `kofi_transaction_id` is Ko-fi's own id for the payment and the PRIMARY KEY. It is the dedupe key,
--     not `message_id`: the same payment keeps its transaction id however Ko-fi labels the delivery.
--   * `message_id` is Ko-fi's id for the delivery message, kept so a payment can be matched to what Ko-fi
--     shows the creator.
--   * `type` is `Donation`, `Subscription`, `Commission` or `Shop Order` as delivered; only `Donation`
--     ever grants anything.
--   * `amount` and `currency` are as Ko-fi wrote them (`'3.00'`, `'USD'`), TEXT because they are money
--     strings, like `donation_events.amount`. Nullable: a delivery may carry neither.
--   * `email` and `from_name` are the supporter's address and display name. They are written ONLY for a
--     payment that qualifies as a donation (so there was a reason to hold them), and `email` is the one
--     the code was mailed to: the mail's recipient is read from this row, never from a request.
--     THIS TABLE HOLDS PERSONAL DATA, which the privacy policy describes (updated 2026-12-24, #281).
--   * `received_at` is epoch milliseconds, the instant the first delivery arrived.
--   * `outcome` is where the payment stands: `pending` (a donation with an address; the code is minted
--     and mailed after the row exists, so a row still `pending` is an attempt that died or has not
--     finished), `mail_failed` (a code was minted and the mail did not go; Ko-fi's retry tries again),
--     `code_sent` (the mail went; nothing more will ever happen for this payment), `no_email` (a donation
--     with no usable address; nothing is minted, because a code nobody can receive is a dead secret) or
--     `ignored:<why>` (`type`, `currency`, `amount`). `pending` and `mail_failed` are the two a retry
--     may act on; the other outcomes are final.
--   * `mail_attempts` counts the sends begun for this payment. It is incremented BEFORE the send and is
--     what the mail's idempotency key is built from, because an `email_log` claim stays spent after a
--     failed send: attempt 1 is `donation-code:<id>`, attempt n is `donation-code:<id>:<n>`.
--
-- THE PRIMARY KEY IS THE MUTEX. The writer inserts with `ON CONFLICT DO NOTHING RETURNING`, and a
-- returned row means this delivery owns the payment while an empty answer means an earlier one does, so
-- two retries that race cannot both be the first. No read-then-write check stands in for it.
--
-- There is no foreign key: a Ko-fi supporter has no tenant and no account here, and the code they are
-- mailed is bound to an account only when they spend it (`donation_codes`, migration 0022).
--
-- Not idempotent, like the rest: a second application must fail loudly (table exists). Additive, so it is
-- applied to production by hand BEFORE the Worker that writes this table is deployed.

CREATE TABLE kofi_donations (
  kofi_transaction_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  type TEXT NOT NULL,
  amount TEXT,
  currency TEXT,
  email TEXT,
  from_name TEXT,
  received_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'code_sent', 'mail_failed', 'no_email') OR outcome LIKE 'ignored:%'),
  mail_attempts INTEGER NOT NULL DEFAULT 0
);
