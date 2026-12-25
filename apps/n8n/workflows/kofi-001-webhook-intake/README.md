# kofi-001-webhook-intake

Ko-fi's one webhook URL points at this workflow. It receives the POST on `/webhook/kofi`, decodes the
`data` field, writes an **intake** row to `workflow_log` recording what the payload claims about
itself, routes the delivery to one workflow per support type, and relays that workflow's answer back
to Ko-fi as the HTTP response.

## Why it exists

The processing workflows decide an outcome for a payment, and the Worker answers a **replay** with
the stored row's outcome whatever the retry's own fields say. So when a delivery lands on a
`kofi_transaction_id` that already exists, the delivered `type` and flags are gone from the record
before anyone reads them. Logging before anything downstream runs fixes that: the intake row carries
the payload's own `type`, `amount`, `currency`, `is_subscription_payment`,
`is_first_subscription_payment`, `tier_name`, shop-item count and presence flags, while the
downstream workflows' rows carry the decisions they made. **The intake row is written before the
route is chosen.**

The intake never decides what a payment is worth. It does not verify the `verification_token`,
classify the payment, mint a code or send mail: the Worker (`apps/mcp/src/kofi.ts`) does the first
two, `kofi-010-donation-email` the rest. The route below is an n8n-side choice of *which workflow
runs* and **grants nothing**; a delivery that claims a type it does not deserve is still classified
by the Worker.

## Routing

`Prepare Handoff` (`code/route-delivery.js`) reads the claimed `type` and `tierName` and sets `route`
and `child` on the delivery; an IF chain then calls the child by workflow id.

| claimed `type` | `tier_name` | route | child workflow | id |
|---|---|---|---|---|
| `Donation` | any | `tip` | `kofi-020-tip` | `eIs0rAK0fI020Wf1` |
| `Subscription` | empty or whitespace | `monthly` | `kofi-030-monthly` | `eIs0rAK0fI030Wf1` |
| `Subscription` | non-empty | `membership` | `kofi-040-membership` | `eIs0rAK0fI040Wf1` |
| `Shop Order` | any | `shop-order` | `kofi-050-shop-order` | `eIs0rAK0fI050Wf1` |
| anything else: `Commission`, an unknown value, none | any | `other` | `kofi-070-other-type` | `eIs0rAK0fI070Wf1` |

Nothing is dropped and nothing is left unanswered: every delivery reaches exactly one child, the
`other` route records it and runs the same email path as a tip, and the Worker decides what it is
worth. Matching is exact and case-sensitive on Ko-fi's documented type strings.

**Fail closed.** Every child call has `onError: continueRegularOutput`, so a child that crashes, is
unpublished or is missing produces an item with no `respond`. `Workflow OK?` passes only
`respond === 'ok'`; everything else, including a child that returned nothing useful, takes
`Log Handoff Retry` and answers `500`, so Ko-fi retries. There is no path from a failed child to a
`200`.

## Prerequisites

No credential and no environment variable: every row goes through `kofi-090-workflow-log`, which owns
`Eisora Log DB`, and the intake only calls other workflows by id. Import and publish all of them in
the same run, **this one last** (`docs/operations/01-deployment.md`); the ids are held in the
`Run …` nodes' `workflowId` locators and in each child's authored `workflow.json`.

## Nodes

`Ko-fi Webhook` → `Parse Delivery` → `Malformed?` → (true) `Row Malformed` → `Log Malformed` →
`Respond 400` / (false) `Row Intake` → `Log Intake` → `Prepare Handoff` → `Is Tip?` →
`Run Tip` / `Is Monthly?` → `Run Monthly` / `Is Membership?` → `Run Membership` / `Is Shop Order?` →
`Run Shop Order` / `Run Other Type` → `Workflow OK?` → (true) `Row Handoff OK` → `Log Handoff OK` →
`Respond 200` / (false) `Row Handoff Retry` → `Log Handoff Retry` → `Respond 500`

- `Ko-fi Webhook` — POST `/webhook/kofi`, `responseMode: responseNode`. Ko-fi sends
  `application/x-www-form-urlencoded` with one `data` field holding a JSON string.
- `Parse Delivery` — Code node (`code/parse-delivery.js`). Decodes `data`, keeps the exact payload
  re-encoded as `data=<encoded>` for the Worker, and reads the payload's self-description (`type`,
  `currency`, `isPublic`, the two subscription flags, `tierName`, `shopItemCount`, `shippingPresent`,
  `paymentTimestamp`, `payloadBytes`, and `emailPresent`/`fromNamePresent`/`messagePresent`
  booleans). Missing `data`, invalid JSON or a non-object body sets `malformed: true` with
  `malformedReason` (`missing_data`, `invalid_json` or `not_object`), the same answers the Worker
  gives for a malformed body.
  **Ko-fi's test sample is the one delivery it changes.** Every test button sends
  `kofi_transaction_id` `00000000-1111-2222-3333-444444444444`, so each press after the first would
  be answered as a replay of it. `Parse Delivery` replaces that id with `kofi-test-<message_id>` in
  both the logged fields and the forwarded body, and sets `testSample: true`. Every other delivery is
  forwarded byte for byte, by `kofi-060-worker-record`, from `formBody`.
- `Malformed?` — `$json.malformed === true`.
- `Row Malformed` / `Log Malformed` — one `malformed_body` row (`stage: 'parse'`, `level: 'warn'`).
- `Row Intake` / `Log Intake` — one `webhook_received` row (`stage: 'intake'`, `level: 'info'`) with
  `kofi_transaction_id` and `message_id` as correlation keys and the payload facts in `detail`.
- `Prepare Handoff` — Code node. The log call replaces the item with its own result, so this node
  re-emits the parsed delivery (`$('Parse Delivery').first().json`) with `route` and `child` added.
- `Is Tip?`, `Is Monthly?`, `Is Membership?`, `Is Shop Order?` — IF nodes on `$json.route`; the last
  one's false branch is `Run Other Type`.
- `Run …` — Execute Workflow nodes, database source, passthrough input, `onError:
  continueRegularOutput`.
- `Workflow OK?` — `$json.respond === 'ok'`. A child's terminal `Result …` Code node returns
  `{ respond: 'ok' | 'worker_failed' | 'email_retry' | 'workflow_retry' }`.
- `Row Handoff OK` / `Row Handoff Retry` and their `Log …` calls — one `handed_off` (`stage:
  'handoff'`, `level: 'info'`) or `handoff_retry` (`level: 'error'`) row with `{ child, route,
  respond }` in `detail`, and the child's `respond` (or `child_returned_no_respond`) in `error` on
  the retry row.
- `Respond 200` — `200 { received: true }`. `Respond 500` — `500 { error: <respond> }`
  (`worker_failed`, `email_retry` or `workflow_retry`), so Ko-fi retries with the same `message_id`.
  `Respond 400` — `400 { error: 'malformed_body' }`.

## Logging

Every terminal branch writes through `kofi-090-workflow-log` before its `Respond …` node, under
`workflow = 'kofi-001-webhook-intake'`. Each log call has `onError: continueRegularOutput`, so a
logger that is down loses the row and never changes Ko-fi's answer. The workflow keeps execution
storage off (`saveDataSuccessExecution`/`saveDataErrorExecution: none`, `saveManualExecutions`/
`saveExecutionProgress` false) and no static data.

| stage | when | outcomes | level |
|---|---|---|---|
| `parse` | body missing `data`, invalid JSON or not an object | `malformed_body` + `malformedReason` | `warn` |
| `intake` | parsed delivery, before the route is chosen | `webhook_received` + payload facts | `info` |
| `handoff` | child returned | `handed_off` (respond `ok`), `handoff_retry` (anything else) | `info` / `error` |

`detail` on the intake row carries `type`, `amount`, `currency`, `isPublic`,
`isSubscriptionPayment`, `isFirstSubscriptionPayment`, `tierName`, `shopItemCount`,
`shippingPresent`, `messagePresent`, `emailPresent`, `fromNamePresent`, `paymentTimestamp`,
`payloadBytes` and `testSample`. **Never logged:** the `verification_token`, the donor's email
address or name, the message text, or any redeem code; presence booleans stand in for the personal
fields, and the raw body is never stored.

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# import disarms every workflow; republish them in order, this one last
./scripts/workflows.sh status      # every row must read armed; this one carries the webhook
```

On a fresh host apply the log table before the first delivery:

```sh
docker compose exec -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql
```

The Ko-fi webhook URL remains `https://eisora-n8n.yashindo.syn-forge.com/webhook/kofi`; the intake
owns that path, and no other workflow has a webhook trigger.
