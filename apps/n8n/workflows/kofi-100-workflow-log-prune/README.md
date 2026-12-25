# kofi-100-workflow-log-prune

The scheduled retention job for `workflow_log`. Every day it deletes rows older than
`KOFI_100_RETENTION_DAYS` (default 90 days) by calling `prune_log_rows()` from
`infra/postgres/01-workflow-log.sql`, then writes one `prune` row through `kofi-090-workflow-log`.
It has no webhook and no trigger from another workflow: it starts on its own schedule.

## Why it exists

A well-formed unauthenticated POST to `/webhook/kofi` reaches `kofi-001-webhook-intake` before the
Worker answers `401`, so it still writes an `intake` row and (through the failing handoff)
`handoff_retry` rows to `workflow_log`; nginx caps the rate per source and globally, but nothing
removed rows once written. This workflow is the time bound: the table keeps the diagnostic record
inside the window and drops what is older. The `intake` row is written before verification and
stays; deleting old rows never touches the diagnostic record of a live delivery inside the window.

## Schedule and window

- Runs once a day at 03:17 UTC (`Daily Schedule`, n8n `scheduleTrigger`). n8n runs in regular mode
  with `GENERIC_TIMEZONE`/`TZ` from the stack `.env`, default UTC.
- Window: `KOFI_100_RETENTION_DAYS`, default **90 days**, set in `compose.yaml`'s n8n environment
  (`${KOFI_100_RETENTION_DAYS:-90}`) and overridable in the stack `.env`. The workflow's
  `.env.example` records the expected value; `check-instance-env.py` refuses a window under 7 days
  or a missing value.
- `prune_log_rows(p_retention_days integer DEFAULT 90)` lives beside the table in
  `infra/postgres/01-workflow-log.sql` and deletes `logged_at < now() - make_interval(days =>
  greatest(p_retention_days, 7))`, returning the number of rows deleted. The documented floor is
  7 days; the `greatest(..., 7)` guard means a missing, zero, negative or 1-6 day window in a
  direct call clamps to the floor and can never prune more aggressively than documented.

## Nodes

`Daily Schedule` → `Prepare Prune` → `Retention Valid?` → (true) `Prune Old Rows` →
`Prune Succeeded?` → (true) `Row Pruned` → `Log Pruned` / (false or invalid window)
`Row Prune Failed` → `Log Prune Failed`

- `Daily Schedule` — `n8n-nodes-base.scheduleTrigger`, every day at 03:17 UTC.
- `Prepare Prune` — Code node (`code/prepare-prune.js`). Reads `KOFI_100_RETENTION_DAYS` from the
  container environment and accepts only an integer of at least 7 days. A missing, non-integer or
  below-floor value returns a failure item (it does not throw) and the node sets
  `onError: continueRegularOutput`, so an unexpected exception also reaches the failure row instead
  of silently ending the schedule with no diagnostic row.
- `Retention Valid?` — IF node on `$json.retentionDays != null`; false routes to `Row Prune Failed`.
- `Prune Old Rows` — Postgres node (`Eisora Log DB`) running `sql/prune-log-rows.sql` with the
  window as one parameter (`prune_log_rows($1::int)`), never SQL interpolation.
  `onError: continueRegularOutput` so a failing prune reaches the failure row below and answers
  nothing else; `Prune Succeeded?` checks that the result carries `deleted`.
- `Prune Succeeded?` — IF node on `$json.deleted != null`.
- `Row Pruned` / `Log Pruned` — one `prune` / `rows_pruned` (`level: info`) row with
  `{ deleted, retentionDays }` in `detail`.
- `Row Prune Failed` / `Log Prune Failed` — one `prune` / `prune_failed` (`level: error`) row with
  the validation or Postgres error message in `error` and `retentionDays: null` when the window
  itself was rejected.

## Logging

Every branch ends at a call to `kofi-090-workflow-log` with `onError: continueRegularOutput`, so a
down logger loses the row and changes nothing else. Rows keep `workflow =
'kofi-100-workflow-log-prune'` and go through the one shared insert; this workflow never writes
`workflow_log` directly. Execution storage stays off (`saveDataSuccessExecution` /
`saveDataErrorExecution: none`, `saveManualExecutions` / `saveExecutionProgress` false) and no
static data is used. The row carries counts and the retention window, never a secret.

## Prerequisites

| credential | type | used by |
| --- | --- | --- |
| `Eisora Log DB` | `postgres` | `Prune Old Rows` |

The credential already exists for `kofi-090-workflow-log` (host `postgres`, port `5432`, database
`n8n`, user `n8n`, password `POSTGRES_PASSWORD` from the stack `.env`); import remaps its id by
name. Install the prune function before arming this workflow: re-apply
`infra/postgres/01-workflow-log.sql` on the host (idempotent: `CREATE TABLE IF NOT EXISTS`,
`CREATE OR REPLACE FUNCTION`).

```sh
docker compose exec -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql
```

## Operator integration

- `workflows.sh import` imports this workflow with the rest; it disarms every workflow, so
  republish it in the usual order after `kofi-090-workflow-log` and confirm with
  `./scripts/workflows.sh status` that it reads `armed`. A schedule that is not published/armed
  never fires.
- To run one prune by hand on the host without waiting for the schedule, or to count what a window
  would delete: `./scripts/prune-workflow-log.sh [days]` and
  `./scripts/prune-workflow-log.sh --dry-run [days]`. It calls the same `prune_log_rows()` /
  `workflow_log` SQL through the `postgres` container.
- To change the window, change `KOFI_100_RETENTION_DAYS` in the stack `.env` and recreate the
  `n8n` service so the environment is re-injected (`docker compose up -d n8n`); keep it at 7 days
  or more.

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# import disarms every workflow; republish kofi-090 first and this workflow after it
./scripts/workflows.sh status
```

Workflow id `eIs0rAK0fI100Wf1`.

## Environment

The retention window reaches the workflow through the container environment, not a workflow `.env`
file: `compose.yaml` sets `KOFI_100_RETENTION_DAYS` to `${KOFI_100_RETENTION_DAYS:-90}` from the
stack's `.env`. `.env.example` records `KOFI_100_RETENTION_DAYS` for the layout check and a fresh
host.
