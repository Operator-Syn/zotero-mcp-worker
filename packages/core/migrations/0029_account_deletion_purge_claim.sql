-- 0029_account_deletion_purge_claim.sql
-- Account deletion (issue #379): an atomic purge claim, so cancelling a deletion and purging the account cannot
-- interleave.
--
-- `accounts.deletion_purge_started_at` is an epoch-millisecond instant, NULL until the cron sweep claims a due
-- account. The claim is one conditional UPDATE; once it is set, `DELETE /connect/account/deletion` answers 409
-- instead of clearing the request, and every purge statement matches only while the claim it holds is still on the
-- row. A sweep that fails before the row batch (the authorization Worker, R2) puts the claim back to NULL; one that
-- dies without doing so leaves a claim the next sweep takes over once it is older than the lease.
--
-- Not idempotent, like the rest: a second application must fail loudly (duplicate column).

ALTER TABLE accounts ADD COLUMN deletion_purge_started_at INTEGER;
