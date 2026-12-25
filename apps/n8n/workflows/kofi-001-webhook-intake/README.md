# kofi-001-webhook-intake

Ko-fi's one webhook URL points at this workflow. It receives the POST on `/webhook/kofi`, decodes the
`data` field, writes an **intake** row to `workflow_log` recording what the payload claims about
itself, and only then hands the parsed delivery to `kofi-010-donation-email` as a sub-workflow and
relays that workflow's answer back to Ko-fi as the HTTP response.

## Why it exists

The processing workflow decides an outcome for a payment, and the Worker answers a **replay** with
the stored row's outcome whatever the retry's own fields say. So when a delivery lands on a
`kofi_transaction_id` that already exists, the delivered `type` and flags are gone from the record
before anyone reads them — a replayed sample transaction id can hide whether a payment was a
`Donation`, a `Subscription` or a `Shop Order`. Logging before anything downstream runs fixes that:
the intake row carries the payload's own `type`, `amount`, `currency`, `is_subscription_payment`,
`is_first_subscription_payment`, `tier_name`, shop-item count and presence flags, while the
processing workflow's rows carry the decision it made.

The intake never decides anything. It does not verify the `verification_token`, classify the
payment, mint a code or send mail — the Worker (`apps/mcp/src/kofi.ts`) and
`kofi-010-donation-email` do. It parses, logs, calls and answers.

## Prerequisites

| credential | type | used by |
|---|---|---|
| `Eisora Log DB` | `postgres` | `Log Malformed`, `Log Intake`, `Log Handoff OK`, `Log Handoff Retry` |

Create `Eisora Log DB` once in the n8n UI over NetBird (host `postgres`, port `5432`, database `n8n`,
user `n8n`, password `POSTGRES_PASSWORD` from the stack `.env`) and apply
`infra/postgres/01-workflow-log.sql` on the host before the first delivery. This workflow reads no
environment variables, so it has no `.env.example` and needs no Compose `env_file` of its own.

It calls `kofi-010-donation-email` by its n8n workflow id, `eIs0rAK0fI010Wf1`, held in the
`Run Donation Email` node's `workflowId` locator; import that workflow in the same import run so the
id exists in the database before the intake is armed.

## Nodes

`Ko-fi Webhook` → `Parse Delivery` → `Malformed?` → (true) `Log Malformed` → `Respond 400` /
(false) `Log Intake` → `Prepare Handoff` → `Run Donation Email` → `Workflow OK?` →
(true) `Log Handoff OK` → `Respond 200` / (false) `Log Handoff Retry` → `Respond 500`

- `Ko-fi Webhook` — POST `/webhook/kofi`, `responseMode: responseNode`. Ko-fi sends
  `application/x-www-form-urlencoded` with one `data` field holding a JSON string.
- `Parse Delivery` — Code node (`code/parse-delivery.js`). Decodes `data`, keeps the exact payload
  re-encoded as `data=<encoded>` for the Worker handoff, reads the recipient and amount for the
  email, and reads the payload's self-description (`type`, `currency`, `isPublic`, the two
  subscription flags, `tierName`, `shopItemCount`, `shippingPresent`, `paymentTimestamp`,
  `payloadBytes`, and `emailPresent`/`fromNamePresent`/`messagePresent` booleans) for the intake
  row. Missing `data`, invalid JSON or a non-object body sets `malformed: true` with
  `malformedReason` (`missing_data`, `invalid_json` or `not_object`), the same answers the Worker
  gives for a malformed body.
  **Ko-fi's test sample is the one delivery it changes.** Every test button sends
  `kofi_transaction_id` `00000000-1111-2222-3333-444444444444`, so each press after the first would
  be answered as a replay of it. `Parse Delivery` replaces that id with `kofi-test-<message_id>` in
  both the logged fields and the forwarded body, and sets `testSample: true`. Each press is then its
  own payment all the way through: a row in the Worker, and for a qualifying type a real redeem code
  mailed to the sample address. A Ko-fi retry of one press keeps its `message_id`, so its id too.
- `Malformed?` — `$json.malformed === true`.
- `Log Malformed` — `malformed_body` row (`stage: 'parse'`, `level: 'warn'`).
- `Log Intake` — one `webhook_received` row (`stage: 'intake'`, `level: 'info'`) with
  `kofi_transaction_id` and `message_id` as correlation keys and the payload facts in `detail`.
- `Prepare Handoff` — Code node. The `Log Intake` Postgres node replaces the item with its query
  result, so this node re-emits the parsed delivery (`$('Parse Delivery').first().json`) for the
  sub-workflow call.
- `Run Donation Email` — Execute Workflow, database source, workflow id `eIs0rAK0fI010Wf1`,
  passthrough input, waits for the sub-workflow. Its input is the parsed delivery item.
  It runs with `onError: continueRegularOutput`, so a crash inside the sub-workflow still reaches the
  retry branch: the item carries no `respond`, a `handoff_retry` row is written with
  `child_returned_no_respond`, and Ko-fi gets `500 { error: 'workflow_retry' }`.
- `Workflow OK?` — `$json.respond === 'ok'` (the sub-workflow's terminal `Result …` Code node
  returns `{ respond: 'ok' | 'worker_failed' | 'email_retry' }`).
- `Log Handoff OK` / `Log Handoff Retry` — one `handed_off` (`stage: 'handoff'`, `level: 'info'`) or
  `handoff_retry` (`stage: 'handoff'`, `level: 'error'`) row with `{ child, respond }` in `detail`,
  and the child's `respond` value in `error` on the retry row.
- `Respond 200` — `200 { received: true }`, the answer Ko-fi expects for a delivery it should not
  retry. `Respond 500` — `500 { error: <respond> }` (`worker_failed` or `email_retry`), so Ko-fi
  retries with the same `message_id`; `Respond 400` — `400 { error: 'malformed_body' }`.

## Logging

Every terminal branch writes to `workflow_log` through a Postgres node before its `Respond …` node,
with `onError: continueRegularOutput` so a logging hiccup never blocks the answer; the workflow
keeps execution storage off (`saveDataSuccessExecution`/`saveDataErrorExecution: none`,
`saveManualExecutions`/`saveExecutionProgress` false) and no static data.

| stage | when | outcomes | level |
|---|---|---|---|
| `parse` | body missing `data`, invalid JSON or not an object | `malformed_body` + `malformedReason` | `warn` |
| `intake` | parsed delivery, before the handoff | `webhook_received` + payload facts | `info` |
| `handoff` | sub-workflow returned | `handed_off` (respond `ok`), `handoff_retry` (respond `worker_failed` / `email_retry`) | `info` / `error` |

`detail` on the intake row carries `type`, `amount`, `currency`, `isPublic`,
`isSubscriptionPayment`, `isFirstSubscriptionPayment`, `tierName`, `shopItemCount`,
`shippingPresent`, `messagePresent`, `emailPresent`, `fromNamePresent`, `paymentTimestamp`,
`payloadBytes` and `testSample`. **Never logged:** the `verification_token`, the donor's email address or name, the
message text, or any redeem code — presence booleans stand in for the personal fields, and the raw
body is never stored. Rows never carry a token or an address.

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# import disarms both workflows; republish kofi-001-webhook-intake and kofi-010-donation-email
./scripts/workflows.sh status      # both must read armed; the intake is the webhook receiver
```

On a fresh host apply the log table before the first delivery:

```sh
docker compose exec -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql
```

The Ko-fi webhook URL remains `https://eisora-n8n.yashindo.syn-forge.com/webhook/kofi`; the intake
owns that path now, and `kofi-010-donation-email` has no webhook trigger.
