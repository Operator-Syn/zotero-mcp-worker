-- 0006_usage_rate.sql
-- The per-tenant token bucket behind the rate limit (issue #7).
--
-- One row per tenant, never one row per window. A bucket that refills by
-- elapsed time needs no pruning job, which a per-minute counter row would; and
-- a fixed window lets a burst straddle two windows and spend twice the limit,
-- which is the shape of the problem this exists to stop.
--
-- `tokens` is REAL because a refill of one token per second cannot be held in
-- whole tokens without quantising the rate to nothing. `updated_at` is epoch
-- milliseconds; the refill is the difference between it and the request's own
-- clock, passed in by the caller.
--
-- This is a different question from `usage_daily`: that table asks how much a
-- tenant may spend in a day, this one asks how fast. Both are charged at
-- admission, and a refusal from this table moves neither.
--
-- Not idempotent, like the rest: a second application must fail loudly.

CREATE TABLE usage_rate (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  tokens REAL NOT NULL CHECK (tokens >= 0),
  updated_at INTEGER NOT NULL
);
