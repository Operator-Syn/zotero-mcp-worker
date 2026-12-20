-- 0004_accounts.sql
-- The identity columns a real Google sign-in needs.
--
-- 0001 created accounts with only the issuer/subject pair that identifies a
-- person. Sign-in also receives an email address, which the consent page shows
-- and the dashboard will name the account by, and it should be refreshable:
-- Google can change it. `updated_at` is the last sign-in that touched the row.
--
-- This is a new file rather than an edit to 0001 because 0001 is history once
-- any database has applied it. 0003 is reserved by another slice in progress;
-- applying 0004 before 0003 exists is a gap in this checkout only, not a
-- renumbering, and `wrangler d1 migrations apply` runs whatever exists in
-- ascending order.
--
-- Not idempotent, like the rest: a second application must fail loudly.

ALTER TABLE accounts ADD COLUMN email TEXT;
ALTER TABLE accounts ADD COLUMN updated_at TEXT;
