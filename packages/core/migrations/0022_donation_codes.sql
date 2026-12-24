-- 0022_donation_codes.sql
-- Redeemable donation codes: a payment that arrives with no way to name the buyer's account becomes a
-- code the buyer spends from the dashboard while signed in (issue #154).
--
-- A Ko-fi payment, a bank transfer or a gift carries no field that says which account it is for, so
-- nothing can grant it at the moment the money lands. The operator turns the payment into one row here,
-- hands the person the code, and the person spends it signed in: the session names the account, the
-- code names the amount, and neither is taken from the other's say-so.
--
--   * `code_hash` is the SHA-256 of the canonical 26-character code, lowercase hex, and is the ONLY form
--     of the code that is ever stored. The plaintext is shown once, to the operator who issued it, and
--     is not recoverable from this table: a copy of the database spends nothing. The code is 128 random
--     bits, so a fast hash is enough: there is nothing to guess and nothing for a slow hash to protect.
--   * `amount` is the money string the payment was worth, as the donation routes write it ('25.00'). It
--     is what the code is worth: the redeem route reads it from here and never from the request.
--   * `created_at` is epoch milliseconds, the instant the operator issued the code.
--   * `redeemed_at` and `redeemed_tenant_id` are NULL until the code is spent. A spent row has
--     `redeemed_at` and, while the tenant exists, `redeemed_tenant_id`, so the operator can say who spent
--     it. The CHECK is one-directional on purpose: a tenant may only be named by a row that is spent. It
--     is NOT "both or neither", because the reference is ON DELETE SET NULL and that rule must be able
--     to null the tenant of a spent code when the tenant is deleted. A both-or-neither CHECK would turn
--     that into a constraint failure and make a tenant with a spent code impossible to delete. A spent
--     code with no tenant is still spent: `redeemed_at` is what the spend tests, never the tenant.
--
-- THE UNIQUE CONSTRAINT AND THE `redeemed_at IS NULL` PREDICATE ARE THE MUTEX. Spending is one
-- `UPDATE ... WHERE code_hash = ? AND redeemed_at IS NULL`, never a read followed by a write, so two
-- requests that race for one code cannot both win: the database admits one and the other matches no row.
--
-- Not idempotent, like the rest: a second application must fail loudly (table exists). Additive, so it
-- is applied to production by hand BEFORE the Worker that reads or writes this table is deployed.

CREATE TABLE donation_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  amount TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  redeemed_tenant_id TEXT REFERENCES tenants (id) ON DELETE SET NULL,
  CHECK (redeemed_tenant_id IS NULL OR redeemed_at IS NOT NULL)
);
