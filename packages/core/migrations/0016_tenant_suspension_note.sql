-- The operator's note on a suspension (issue #111): when it was decided and the
-- sentence the customer is shown. Both are nullable, because a suspension is
-- still valid with no note, and neither changes what `status` allows.
ALTER TABLE tenants ADD COLUMN suspended_at INTEGER;
ALTER TABLE tenants ADD COLUMN suspended_reason TEXT;
