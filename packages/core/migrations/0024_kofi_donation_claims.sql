-- 0024_kofi_donation_claims.sql
-- A Ko-fi donation is claimed by the signed-in account whose email matches the address the donor paid
-- with, instead of being minted into a code and mailed (issue #288).
--
-- The webhook still inserts one row per payment (0023) and still records every delivery, but it no longer
-- mints a code or sends email: Ko-fi cannot deliver a per-donor secret (it posts outward only, has no API
-- to message a supporter, and its receipts share one static template), and the mail was the only way a
-- donor received the boost. The donor now signs in on the dashboard and claims the payment by email.
--
--   * `claimed_at` is epoch milliseconds, NULL until the payment is claimed. It is the claim mutex, like
--     `donation_codes.redeemed_at`: claiming is one `UPDATE ... WHERE outcome = 'pending' AND claimed_at
--     IS NULL RETURNING amount`, never a read followed by a write, so two signed-in requests that race
--     for one payment cannot both win.
--   * `claimed_tenant_id` is the tenant the claim boosted, and follows `donation_codes.redeemed_tenant_id`'s
--     one-directional rule: it is NULL while `claimed_at` is NULL, and the reference is ON DELETE SET NULL
--     so deleting a tenant can null the tenant of a claimed row while `claimed_at` stays set. A claimed
--     payment with no tenant is still claimed: `claimed_at` is what the claim tests, never the tenant.
--   * `outcome` keeps 0023's CHECK list, including `code_sent` and `mail_failed`, so rows written before
--     this migration and the schema itself stay valid; nothing writes those two words any more. `pending`
--     (a qualifying donation with a usable email awaiting a claim) is the ONLY claimable outcome,
--     `no_email` (a qualifying donation with no usable address; the operator settles it by hand) and
--     `ignored:<why>` are never claimed.
--
-- THE PARTIAL INDEX IS THE CLAIM LOOKUP. `idx_kofi_donations_unclaimed_email` covers the unclaimed
-- payments by lowercased address, so the claim route reads only rows still `pending` and unclaimed.
-- Claiming is still decided by the UPDATE's predicate, never by the lookup: a row read here and claimed by
-- another request in between matches nothing on the UPDATE.
--
-- Not idempotent, like the rest: a second application must fail loudly (duplicate column, index exists).
-- Additive, so it is applied to production by hand BEFORE the Worker that reads or writes these columns is
-- deployed, because a Worker that selects a column nothing created answers every claim with an error.

ALTER TABLE kofi_donations ADD COLUMN claimed_at INTEGER;
ALTER TABLE kofi_donations ADD COLUMN claimed_tenant_id TEXT REFERENCES tenants (id) ON DELETE SET NULL;
CREATE INDEX idx_kofi_donations_unclaimed_email ON kofi_donations (lower(email)) WHERE claimed_at IS NULL;
