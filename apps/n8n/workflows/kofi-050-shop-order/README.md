# kofi-050-shop-order

The `shop-order` route: `kofi-001-webhook-intake` calls this workflow for a delivery that claims
`type: Shop Order`. It carries no claim, code, token or Gmail logic: it picks the route and the wording hint, so there is one forward path and one send path
for every type (`kofi-060-worker-record`, `kofi-010-donation-email`).

Workflow id `eIs0rAK0fI050Wf1`, called by id from the intake.

## What it does

`When Executed by Another Workflow` → `Row Routed` → `Log Routed` → `Prepare Record` →
`Run Record` → `Recorded?` → (true) `Shop Order Recorded` → `Row Result` → `Log Result` → `Result`; (false)
`Row Result` directly, so a failed record is logged and answered like any other failure.

1. Logs a `route` / `routed` row under this workflow's name, with `kofi_transaction_id` and
   `message_id`.
2. `Prepare Record` re-emits the delivery (the log call replaced the item) unchanged.
3. `Run Record` calls `kofi-060-worker-record`. `Recorded?` passes only `recorded === true`.
4. `Shop Order Recorded` returns `{ respond: 'ok' }`: a shop order is recorded by the Worker and sends no mail.
5. Logs a `result` row (`completed`, or `failed` carrying the `respond` value) and returns the
   child's `{ respond }` unchanged. **Fail closed:** a child that errors or returns no `respond`
   becomes `respond: 'workflow_retry'`, so the intake answers Ko-fi `500` and Ko-fi retries. Both call
   nodes run with `onError: continueRegularOutput` so the failure reaches that branch.

**No mail.** This route never calls `kofi-010-donation-email`; the Worker records the order (and ignores it as a donation) and the workflow answers `ok`.

## Prerequisites

No credential and no environment variable: the workflow only calls other workflows. Those must be
published first (`kofi-090-workflow-log`, `kofi-060-worker-record`). A call to a workflow that is
not published fails, and the failure is a `500` to Ko-fi, never a silent `200`.

## Logging

Rows under `workflow = 'kofi-050-shop-order'`, written through `kofi-090-workflow-log`: `route:routed` and
`result:completed` / `result:failed`. The `routed` row is written first, so a crash after it still
leaves the delivery's route on record.
