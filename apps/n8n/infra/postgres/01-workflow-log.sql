-- Durable, workflow-owned log for every automation on the stack. n8n's own execution storage is
-- not reliable enough to diagnose a live webhook: successful runs are not saved, failed runs expire,
-- and console.error only reaches container logs. Every workflow writes one row per terminal outcome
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
