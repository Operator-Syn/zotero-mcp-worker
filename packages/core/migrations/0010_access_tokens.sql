-- 0010_access_tokens.sql
-- Self-service access tokens: a signed-in person creates a bearer token on the dashboard for an agent that cannot
-- complete OAuth (issue #83).
--
-- They reuse `tenant_tokens`, the table the hand-provisioned pilot token already lives in, so a token passes through
-- the same lookup, the same gate and the same daily cap, rate bucket and write opt-in as any other tenant request.
-- A row with a NULL `id` is a hand-provisioned pilot token: it is never listed, counted against the limit or revoked
-- by the dashboard. A row with an `id` is self-service.
--
-- `id` is public (it names a row in the dashboard's list and in a revoke request) and is not derivable from the token.
-- `label` is the person's own name for it. `last_used_at` is epoch milliseconds, written at most once an hour, so a
-- token that nobody has used for months is visible as such. A token has no expiry: it lasts until it is revoked, and
-- revoking deletes the row.
--
-- Not idempotent, like the rest: a second application must fail loudly.

ALTER TABLE tenant_tokens ADD COLUMN id TEXT;
ALTER TABLE tenant_tokens ADD COLUMN label TEXT;
ALTER TABLE tenant_tokens ADD COLUMN last_used_at INTEGER;

CREATE UNIQUE INDEX tenant_tokens_by_id ON tenant_tokens (id) WHERE id IS NOT NULL;
