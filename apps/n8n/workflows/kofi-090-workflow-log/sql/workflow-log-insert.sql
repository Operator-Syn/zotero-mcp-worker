INSERT INTO workflow_log
  (workflow, execution_id, stage, level, kofi_transaction_id, message_id, outcome, detail, error)
VALUES
  ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9);
