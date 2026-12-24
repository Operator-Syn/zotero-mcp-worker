-- 0025_donation_codes_kofi.sql
-- A Ko-fi payment also mints a redeemable code, derived in the Worker from the payment's transaction id,
-- and this column links the code row to the payment row.
--
-- The code is not random and is not stored in plaintext: the Worker derives 128 bits from
-- `HMAC-SHA-256(KOFI_CODE_KEY, 'kofi-code:v1:' + kofi_transaction_id)`, encodes the first 16 bytes as the
-- existing 26-character Crockford code, and stores only its SHA-256 in `donation_codes.code_hash`, like
-- every other code (0022). Deriving it statelessly means the same transaction yields the same code on
-- every fetch and no table ever needs to hold the secret. This column is the link back to the payment:
-- one code per payment, and a payment one code.
--
--   * `kofi_transaction_id` is nullable: every operator-issued code keeps NULL and behaves exactly as it
--     did before this migration. A code that carries a value is the one minted for that Ko-fi payment.
--   * The FK follows `kofi_donations.kofi_transaction_id` (the payment's primary key, 0023) with ON DELETE
--     SET NULL, so a payment row that goes away leaves its code as a standalone code rather than an
--     orphaned reference. The code is still spent once by its own `redeemed_at` mutex.
--   * The unique partial index is what makes a repeated fetch free: `INSERT ... ON CONFLICT DO NOTHING`
--     can only ever leave one row per payment, while operator codes (NULL) stay outside the index so any
--     number of them can exist.
--
-- Retroactive rows: Ko-fi `pending` rows recorded before this migration have no code row yet; the first
-- fetch after the deploy mints one for them, so nothing already recorded is stranded.
--
-- Not idempotent, like the rest: a second application fails loudly (duplicate column, index exists).
-- Additive, so it is applied to production by hand BEFORE the Worker that reads or writes this column is
-- deployed, because a Worker that selects a column nothing created answers every code mint with an error.

ALTER TABLE donation_codes
  ADD COLUMN kofi_transaction_id TEXT REFERENCES kofi_donations (kofi_transaction_id) ON DELETE SET NULL;

CREATE UNIQUE INDEX idx_donation_codes_kofi_transaction
  ON donation_codes (kofi_transaction_id)
  WHERE kofi_transaction_id IS NOT NULL;
