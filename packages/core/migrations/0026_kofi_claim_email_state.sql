-- 0026_kofi_claim_email_state.sql
-- Durable state for the donor's claim email, kept on the payment row so the n8n workflow stays
-- stateless across executions (issue #310).
--
-- The n8n workflow that mails the claim notice has execution storage off and no state of its own.
-- A Ko-fi replay after a crash between the Worker recording the payment and Gmail accepting the
-- message used to be skipped forever, and a Gmail failure answered 200 so Ko-fi never retried. The
-- Worker already owns the `kofi_transaction_id` mutex and the derived code, so the email's delivery
-- state lives here, keyed by the same transaction id:
--
--   * `email_status` is the closed vocabulary: `none` (never claimed), `sending` (one execution holds
--     the claim and is mailing), `sent` (Gmail accepted the message; no replay may send again) or
--     `failed` (the send failed; the next Ko-fi retry may claim it again).
--   * `email_attempts` counts the claims begun. The claim increments it and returns the new number;
--     settling a send carries that number back so a stale execution cannot mark a newer claim.
--   * `email_claimed_at` is epoch milliseconds of the current claim. It is the lease: a `sending`
--     row older than `KOFI_EMAIL_CLAIM_LEASE_MS` may be claimed again, so a process that died after
--     claiming cannot strand the email forever.
--   * `email_sent_at` is epoch milliseconds Gmail accepted the message; NULL until then.
--   * `email_updated_at` is epoch milliseconds of the last state change.
--
-- The claim is one atomic UPDATE guarded on `outcome = 'pending' AND claimed_at IS NULL` and on the
-- status/lease predicate, so two concurrent Ko-fi retries cannot both be granted a send. Nothing
-- here holds the redeem code, a token or the donor's address: those never enter the state row.
--
-- Not idempotent, like the rest (a second application fails with a duplicate column). Additive, so
-- it is applied to production by hand BEFORE the Worker that reads or writes these columns deploys,
-- because a Worker on the old schema answers every claim with an error.

ALTER TABLE kofi_donations
  ADD COLUMN email_status TEXT NOT NULL DEFAULT 'none'
  CHECK (email_status IN ('none', 'sending', 'sent', 'failed'));
ALTER TABLE kofi_donations ADD COLUMN email_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kofi_donations ADD COLUMN email_claimed_at INTEGER;
ALTER TABLE kofi_donations ADD COLUMN email_sent_at INTEGER;
ALTER TABLE kofi_donations ADD COLUMN email_updated_at INTEGER;
