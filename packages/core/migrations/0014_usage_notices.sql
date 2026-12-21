-- Usage notices: one row per announcement a tenant has already been told (issues #109, #115).
--
-- A notice is spoken once per (tenant, kind, threshold, cycle). The row is the
-- memory: the insert that creates it is the announcement, and a second insert
-- of the same key changes nothing, so two concurrent calls that cross the same
-- threshold cannot both speak.
--
-- `kind` separates the families that share this table. 'usage' is the daily
-- allowance (50, 75, 90 and 100, as percentages of the day's limit); 'boost' is
-- reserved for the boost reminders (#28, #110), which add no table of their own.
-- Nothing writes 'boost' yet.
--
-- `cycle_key` is what resets the memory. For 'usage' it is the allowance day,
-- the same `usageDay()` string `usage_daily` counts under, so yesterday's rows
-- never silence today's notice and no job has to delete them.
--
-- `announced_at` is epoch milliseconds like every other instant in this schema.
CREATE TABLE usage_notices (
  tenant_id    TEXT    NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL CHECK (kind IN ('usage', 'boost')),
  threshold    INTEGER NOT NULL,
  cycle_key    TEXT    NOT NULL,
  announced_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, kind, threshold, cycle_key)
);
