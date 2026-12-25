-- Durable, workflow-owned log for every automation on the stack. n8n's own execution storage is off
-- by design (raw deliveries can carry secrets and its retention is not diagnostic), and console.error
-- only reaches container logs. Every workflow writes one row per terminal outcome
-- here through a Postgres node ("Log …") on the terminal branch, before the Respond node.
-- Never store secrets, redeem codes or recipient addresses in detail or error.
CREATE TABLE IF NOT EXISTS workflow_log (
  id bigserial PRIMARY KEY,
  logged_at timestamptz NOT NULL DEFAULT now(),
  workflow text NOT NULL,
  execution_id text,
  stage text NOT NULL,
  level text NOT NULL DEFAULT 'info',
  kofi_transaction_id text,
  message_id text,
  outcome text,
  detail jsonb,
  error text
);

CREATE INDEX IF NOT EXISTS workflow_log_logged_at_idx ON workflow_log (logged_at DESC);
CREATE INDEX IF NOT EXISTS workflow_log_workflow_idx ON workflow_log (workflow, logged_at DESC);
CREATE INDEX IF NOT EXISTS workflow_log_txn_idx ON workflow_log (kofi_transaction_id);

-- Retention: kofi-100-workflow-log-prune calls this daily with KOFI_100_RETENTION_DAYS (default
-- 90 days). The function lives beside the table it prunes so the table, its indexes and its
-- retention are owned by this one file. The documented floor is 7 days (check-instance-env.py
-- enforces it at the gate and prepare-prune.js rejects a smaller value before calling this);
-- greatest(..., 7) is the SQL-side guard, so a direct call with a missing, zero, negative or
-- 1-6 day window clamps to the floor and can never prune more aggressively than documented.
CREATE OR REPLACE FUNCTION prune_log_rows(p_retention_days integer DEFAULT 90)
RETURNS bigint
LANGUAGE sql
AS $$
  WITH deleted AS (
    DELETE FROM workflow_log
    WHERE logged_at < now() - make_interval(days => greatest(p_retention_days, 7))
    RETURNING 1
  )
  SELECT count(*) FROM deleted;
$$;
