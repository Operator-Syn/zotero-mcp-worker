# kofi-010-donation-email

Ko-fi's webhook lands here instead of directly on the Eisora Worker. The workflow forwards the
delivery to the Worker so the payment is recorded, and emails the donor a claim notice through Gmail
when the Worker says the delivery created a new qualifying donation. That notice carries the redeem
code the Worker derives for the payment, fetched from `POST /kofi/code`; the email-claim path on the
dashboard stays as the fallback sentence.

## Why it exists

Ko-fi allows one webhook URL per page. Pointing it at the Worker records the payment but tells the
donor nothing. This workflow adds the one donor-facing email the flow wants — "your donation is ready
to claim" — without touching Mailjet's allowance, and now also delivers the code the Worker derived
from the payment's transaction id so the donor can enter it on the dashboard. The Worker still holds
the HMAC key (`KOFI_CODE_KEY`), mints nothing to the webhook caller and stores only the code's hash;
this workflow fetches the formatted code once with a bearer token and puts it in the email.

It is not a second source of truth. The Worker still verifies Ko-fi's `verification_token`, classifies
the payment (type, USD, the $1.25 floor, a usable email), and is the mutex on `kofi_transaction_id`.
The workflow only reads the Worker's answers:

| Worker answer | Workflow does |
|---|---|
| `200 { received: true, outcome: 'pending', created: true }` | fetches the code and sends the claim email, answers `200 { received: true }` |
| `200 { ..., outcome: 'pending', created: false }` (replay) | no email, answers `200 { received: true }` |
| `200 { ..., outcome: 'no_email' \| 'ignored:*' }` | no email, answers `200 { received: true }` |
| anything else (401, 400, 413, 500, network) | answers `500 { error: 'worker_failed' }` so Ko-fi retries |

The email is best-effort: `Send Claim Email` is set to continue on the error output so a Gmail failure
is logged to `workflow_log` (`email_failed`) and Ko-fi still answers `200` (the donation is recorded;
the donor can still claim on the dashboard).

If the code fetch fails after its one retry, the email is still sent without the code paragraph and a
`warn` log row records `email_sent_without_code` with the fetch error; a recorded donation never
loses its email.

## Prerequisites

| credential | type | used by |
|---|---|---|
| `Eisora Gmail` | `gmailOAuth2` | `Send Claim Email` |
| `Eisora Log DB` | `postgres` | `Log Malformed`, `Log Worker Failure`, `Log Skipped`, `Log Email Sent`, `Log Email Failed` |

Create `Eisora Gmail` in the n8n UI over NetBird — see `docs/operations/01-deployment.md`. The
`From:` is `operator.synaciel@gmail.com`, the account the credential authenticates, and n8n's Gmail
OAuth2 credential grants read/modify on that mailbox. `Eisora Log DB` connects to the stack's own
PostgreSQL (`host postgres`, port `5432`, database `n8n`, user `n8n`, password `POSTGRES_PASSWORD`
from the stack `.env`); create it once in the same UI, and apply
`infra/postgres/01-workflow-log.sql` to create `workflow_log`.

The Worker needs `KOFI_CODE_KEY` (the HMAC key the code is derived with) and `KOFI_CODE_TOKEN` (the
bearer this workflow presents to `POST /kofi/code`) set before its deploy; see
`apps/mcp/docs/16-kofi.md`. This workflow's `.env` carries the same token value as
`KOFI_010_CODE_TOKEN`.

## Environment

`KOFI_010_WORKER_URL` (the Worker's `/kofi/webhook`), `KOFI_010_DASHBOARD_URL` (the statement page
where the donor claims) and `KOFI_010_CODE_URL` (the Worker's `/kofi/code`) are public URLs.
`KOFI_010_CODE_TOKEN` is the shared bearer for `/kofi/code`, so the committed `.env.example` holds a
placeholder only; the real value lives in the gitignored `.env` beside this README on the host
(`chmod 600`), never in a workflow file or the repository. The token is only ever sent in the
`Authorization` header, never in a URL.

## Nodes

`Ko-fi Webhook` → `Parse Delivery` → `Malformed?` → (true) `Log Malformed` → `Respond 400` /
(false) `Forward to Worker` → `Worker Accepted?` → (true) `Should Email?` → (false) `Log Skipped` →
`Respond OK` / (true) `Fetch Donation Code` → `Render Claim Email` → `Send Claim Email` → (sent)
`Log Email Sent` → `Respond OK` / (error) `Log Email Failed` → `Respond OK`; `Worker Accepted?`
(false) → `Log Worker Failure` → `Respond Retry`

- `Ko-fi Webhook` — POST `/webhook/kofi`, `responseMode: responseNode`. Ko-fi sends
  `application/x-www-form-urlencoded` with one `data` field holding JSON.
- `Parse Delivery` — decodes `data`, keeps the payload re-encoded as `data=<encoded>` so the Worker
  receives the same fields, and reads the recipient and amount for the email. Malformed bodies
  answer `400 { error: 'malformed_body' }`, like the Worker, and carry `malformedReason`
  (`missing_data`, `invalid_json` or `not_object`) for the log.
- `Forward to Worker` — posts the form body to `KOFI_010_WORKER_URL` and returns
  `{ status, body, delivery }`; a non-200 never throws here. A transport failure returns `status: 0`
  with `forwardError`, so the log says why the Worker could not be reached.
- `Should Email?` — `body.created === true && body.outcome === 'pending'`.
- `Fetch Donation Code` — `POST`s `{ kofi_transaction_id: delivery.kofiTransactionId }` to
  `KOFI_010_CODE_URL` with `Authorization: Bearer $env.KOFI_010_CODE_TOKEN`, retrying once on a 5xx
  inside the node. Returns `{ delivery, code, codeStatus, codeError, attempts }`; a still-failed
  fetch sets `code: null`, `codeStatus: 'unavailable'` and the reason in `codeError` so the email
  still goes out and the log records why.
- `Render Claim Email` — Code node (`code/render-claim-email.js`). Builds `emailSubject` and
  `emailHtml` in the same branded inline-styled shell as `packages/core/src/mail-templates/shared.ts`
  and `palette.ts` (desk, paper card, manila band, red pen rule, serif body, monospace slip),
  escapes every dynamic value, formats the amount to two decimals, and returns the input fields plus
  `emailSubject`/`emailHtml`. The redeem code appears only in the HTML body slip, never in the
  subject, logs or console.
- `Send Claim Email` — Gmail, HTML (`emailType: html`) with `appendAttribution: false`, sending
  `{{ $json.emailSubject }}` and `{{ $json.emailHtml }}` to `$json.delivery.email`.
  `onError: continueErrorOutput`: a Gmail failure takes the error output to `Log Email Failed`,
  never stopping the `200` answer.
- `Log Malformed`, `Log Worker Failure`, `Log Skipped`, `Log Email Sent`, `Log Email Failed` —
  Postgres nodes running `sql/workflow-log-insert.sql` with the credentials collapsing into an array
  of nine values (see below). Each has `onError: continueRegularOutput` so a logging hiccup never
  blocks the webhook answer.

## Logging

n8n execution storage is off (`saveDataSuccessExecution`/`saveDataErrorExecution: none`, manual
execution saving and progress off, and the stack's `EXECUTIONS_DATA_SAVE_*` env pinned off), because
raw deliveries carry secrets and `console.error` only reaches container logs. So every terminal
outcome writes one row to `workflow_log` (created by `infra/postgres/01-workflow-log.sql`) through a
Postgres node, and the `Respond …` node only runs after that write.

| stage | when | outcomes | level |
|---|---|---|---|
| `parse` | body missing `data`, invalid JSON or not an object | `malformed_body` + `malformedReason` | `warn` |
| `forward` | Worker unreachable or non-200 | `worker_unreachable`, `worker_http_<status>` | `error` |
| `decision` | Worker accepted but no email sent (replay, `ignored:*`, `no_email`) | Worker outcome, replay as `pending_replay` | `info` |
| `email` | after Gmail send | `email_sent`, `email_sent_without_code` | `info` / `warn` |
| `email` | Gmail error output | `email_failed` | `error` |

Columns: `logged_at`, `workflow`, `execution_id`, `stage`, `level`, `kofi_transaction_id`,
`message_id`, `outcome`, `detail` (jsonb) and `error`. `detail` carries the diagnostic fields —
HTTP status and Worker body, `created`, `amount`, `codeStatus`/`codeError`/`attempts`, Gmail message
id or error message. **Never logged:** the redeem code, any token, the donor's email address or name
(only `emailPresent: boolean`). The code-fetch failure reason is safe; the code itself never leaves
its two nodes.

Query it on node1:

```sh
docker compose exec -T postgres psql -U n8n -d n8n -c \
  "SELECT logged_at, stage, level, outcome, kofi_transaction_id, detail, error
     FROM workflow_log ORDER BY logged_at DESC LIMIT 20;"
docker compose exec -T postgres psql -U n8n -d n8n -c \
  "SELECT logged_at, stage, outcome, detail, error FROM workflow_log
    WHERE kofi_transaction_id = '<transaction id>' ORDER BY logged_at;"
```

A delivery with **no row at all** means the execution died before reaching a terminal branch (for
example n8n itself failed to start it) — look at the n8n execution/log while it is still retained;
every branch does reach a log node.

## The email

Subject: "Your Ko-fi donation to Eisora". Body: a branded HTML card matching every Eisora template
— desk background, centered 560px paper card, manila `Eisora` band, red pen rule, serif body — with
inline styles only (no `<style>` block, no CSS variables). It states the amount in USD; when the
code was fetched, the instruction to enter the code on the payments page at `KOFI_010_DASHBOARD_URL`
and the code itself on a monospace slip of older paper at the bottom, with the email-claim path as
the fallback sentence for a donor who gave with a different address or lost the code; when the fetch
failed, the email-claim sentences alone and no slip. It ends with the boost doubling the daily
allowance and request pace for thirty days from the day it is linked. The subject is unchanged from
the plain-text version.

## Secret handling and n8n execution storage

The raw Ko-fi delivery carries `verification_token` and the donor's address, and the rendered email
carries the live redeem code. n8n's execution storage is therefore off at three layers:
`compose.yaml` pins `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `EXECUTIONS_DATA_SAVE_ON_ERROR=none`
and `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false`; this workflow's `settings` sets
`saveDataSuccessExecution` and `saveDataErrorExecution` to `none`, with `saveManualExecutions` and
`saveExecutionProgress` false; `check-workflow-layout.py` fails a workflow that re-enables any of
them or whose Log node reads `verification_token`, `from_name` or a bare `code`. A normal run leaves
no `execution_data` or `execution_entity` row. Diagnostics live in `workflow_log`, which stores only
`codeStatus`/`codeError`, `emailPresent` and other safe facts — never the code, token or donor's
address. A host that ran an earlier revision can still hold old execution rows for
`EXECUTIONS_MAX_AGE_HOURS`; purge them once after deploying this revision (command in
`docs/operations/01-deployment.md`).

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# then publish/activate in the UI; ./scripts/workflows.sh status must read armed
```

On a fresh host apply the log table before the first delivery:

```sh
docker compose exec -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql
```
