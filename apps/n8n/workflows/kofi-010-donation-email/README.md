# kofi-010-donation-email

The one shared send path. Ko-fi's webhook lands in `kofi-001-webhook-intake`, which logs it and
routes it to a type workflow (`kofi-020-tip`, `-030-monthly`, `-040-membership`, `-070-other-type`);
that workflow has the Worker record the payment (`kofi-060-worker-record`) and then calls this one,
which decides whether the donor gets a claim email and sends it through Gmail. The notice carries the
redeem code the Worker derives for the payment, fetched from `POST /kofi/code`. The dashboard redeems
only that code; the email-claim fallback was removed by issue #315, so no sentence here may point at
an email field.

This workflow is **claim, code, render, send, settle and nothing else**: it no longer forwards the
delivery (that is `kofi-060-worker-record`) and owns no Postgres node (every row goes through
`kofi-090-workflow-log`). Claim-through-settle stays in this one workflow on purpose, so the claim and
its settlement can never be split across a boundary a crash could fall into. The type workflows must
not copy any of it.

The workflow keeps **no state between executions** (issue #310). The Worker owns the payment row and
the claim email's durable delivery state (`kofi_donations.email_status`, migration `0026`), keyed by
`kofi_transaction_id`: this workflow claims the one send before calling Gmail and settles it as sent
or failed after. A Ko-fi replay after a crash, or a retry after a Gmail failure, can therefore recover
an unsent email, and two concurrent retries cannot both send.

## Why it exists

Ko-fi allows one webhook URL per page, and `kofi-001-webhook-intake` owns it. Pointing the URL at the
Worker records the payment but tells the donor nothing. This workflow adds the one donor-facing email
the flow wants, "your donation is ready to claim", without touching Mailjet's allowance, and delivers
the code the Worker derived from the payment's transaction id so the donor can enter it on the
dashboard. The Worker still holds the HMAC key (`KOFI_CODE_KEY`), mints nothing to the webhook caller
and stores only the code's hash; this workflow fetches the formatted code once with a bearer token and
puts it in the email.

It is not a second source of truth. The Worker still verifies Ko-fi's `verification_token`, classifies
the payment (type, USD, the $1.00 Ko-fi floor, a usable email), and is the mutex on `kofi_transaction_id`.
This workflow receives the Worker's answer from `kofi-060-worker-record` (`{ recorded, status, body,
delivery }`) and asks the Worker's email state endpoints for permission to send. **The pending decision
lives here** (`Should Email?`), so no type workflow repeats it:

| Worker answer in `body` | Workflow does |
|---|---|
| `200 { received: true, outcome: 'pending', created: true }` | claims the email send, then fetches the code and sends the claim email; returns `{ respond: 'ok' }` |
| `200 { ..., outcome: 'pending', created: false }` (replay) | claims the email send: a still-unsent email is recovered and sent; an already-sent one is skipped with `email_already_sent`; returns `{ respond: 'ok' }` |
| `200 { ..., outcome: 'no_email' \| 'ignored:*' }` | no email; returns `{ respond: 'ok' }` |

A Worker failure (401, 400, 413, 500, network) never reaches this workflow: `kofi-060-worker-record`
answers `worker_failed` and the caller stops there.

The claim email's state is claimed and settled through three Worker routes, all authenticated with the
same `KOFI_010_CODE_TOKEN` bearer as `/kofi/code`:

| route | body | answer | meaning |
|---|---|---|---|
| `POST /kofi/email/claim` | `{ kofi_transaction_id }` | `200 { send: true, attempt, recipient, amount }` | this execution may send; `attempt` is the claim number, and `recipient`/`amount` are the stored payment row's values the workflow renders and sends to |
| | | `500 { error: 'internal' }` | a stored pending row with no address or amount is refused closed, never granted |
| | | `200 { send: false, state: 'sent' }` | the email was already sent; skip |
| | | `200 { send: false, state: 'in_progress' }` | another execution holds a live claim; answer `500` so Ko-fi retries |
| | | `200 { send: false, state: 'not_claimable' }` | the payment is not `pending`/unclaimed; skip |
| `POST /kofi/email/sent` | `{ kofi_transaction_id, attempt }` | `200 { marked: boolean }` | Gmail accepted the message; `false` means the claim was stale or already settled |
| `POST /kofi/email/failed` | `{ kofi_transaction_id, attempt }` | `200 { marked: boolean }` | Gmail failed; the next Ko-fi retry may claim the email again |

A granted claim returns the stored `recipient` and `amount` from the `kofi_donations` row; the workflow renders and sends to those values only, never the replayed delivery's fields. A stored pending row missing either is refused rather than granted (issue #391).

A claim is a lease of ten minutes (`KOFI_EMAIL_CLAIM_LEASE_MS` in `@zmcp/core`): a `sending` row older
than that may be claimed again, so an execution that died after claiming cannot strand the email. A
Gmail failure marks the send `failed` and returns `{ respond: 'email_retry' }` up through the type workflow to the
intake, which answers Ko-fi `500 { error: 'email_retry' }`, so Ko-fi retries and the retry claims the unsent email again.

**The delivery guarantee is at-least-once, with a bounded duplicate window — never exact-once.**
Gmail has no provider idempotency key. The claim mutex prevents concurrent duplicates and the `sent`
state prevents replay duplicates, but if Gmail accepts the message and the execution dies (or times
out) before `/kofi/email/sent` marks it sent, the state stays `sending`; after the lease expires a
Ko-fi retry may claim and send again. The same window opens when the mark-sent call itself fails
after Gmail accepted (the workflow logs `email_sent_state_unmarked` and returns `{ respond: 'ok' }` so
the intake still answers `200` and does not invite an immediate duplicate). Recovery is chosen over silence: a lost claim email is worse than
a rare duplicate, and the window is bounded by the lease and Ko-fi's retry schedule.

If the code fetch fails after its one retry, the email is still sent without the code paragraph and a
`warn` log row records `email_sent_without_code` with the fetch error; a recorded donation never
loses its email.

## Prerequisites

| credential | type | used by |
|---|---|---|
| `Eisora Gmail` | `gmailOAuth2` | `Send Claim Email` |

Create `Eisora Gmail` in the n8n UI over NetBird — see `docs/operations/01-deployment.md`. The
`From:` is `operator.synaciel@gmail.com`, the account the credential authenticates, and n8n's Gmail
OAuth2 credential grants read/modify on that mailbox. The log rows go through
`kofi-090-workflow-log`, whose `Eisora Log DB` credential is described in its README; this workflow
holds no database credential.

The Worker needs `KOFI_CODE_KEY` (the HMAC key the code is derived with) and `KOFI_CODE_TOKEN` (the
bearer this workflow presents to `/kofi/code` and `/kofi/email/*`) set before its deploy, and
migration `0026_kofi_claim_email_state.sql` applied to its D1 database before the Worker that reads
the email state columns deploys; see `apps/mcp/docs/16-kofi.md`. This workflow's `.env` carries the
same token value as `KOFI_010_CODE_TOKEN`.

## Environment

`KOFI_010_DASHBOARD_URL` (the statement page where the donor claims), `KOFI_010_CODE_URL` (the
Worker's `/kofi/code`) and the three email state URLs, `KOFI_010_EMAIL_CLAIM_URL`,
`KOFI_010_EMAIL_SENT_URL` and `KOFI_010_EMAIL_FAILED_URL`, are public URLs. `KOFI_010_CODE_TOKEN` is
the shared bearer for `/kofi/code` and `/kofi/email/*`, so the committed `.env.example` holds a
placeholder only; the real value lives in the gitignored `.env` beside this README on the host
(`chmod 600`), never in a workflow file or the repository. The token is only ever sent in the
`Authorization` header, never in a URL. `.env.example` lists exactly what this workflow reads;
`KOFI_010_WORKER_URL`, which it used to carry, now belongs to `kofi-060-worker-record`, and the
existing host `.env` can keep the line harmlessly until the next edit.

## Nodes

This workflow has no webhook trigger. It starts when a type workflow executes it, receiving the item
`kofi-060-worker-record` returned (`recorded`, `status`, `body` and the `delivery`, which carries an
`emailHint`) on `When Executed by Another Workflow` (passthrough input).

`When Executed by Another Workflow` → `Should Email?` → (false) `Row Skipped` → `Log Skipped` →
`Result OK` / (true) `Claim Email Send` → `Claim Granted?` → (true) `Fetch Donation Code` →
`Render Claim Email` → `Send Claim Email` → (sent) `Mark Email Sent` → `Row Email Sent` →
`Log Email Sent` → `Result OK` / (error) `Mark Email Failed` → `Row Email Failed` →
`Log Email Failed` → `Result Email Retry`; `Claim Granted?` (false) → `Claim Retryable?` →
(true) `Row Email Retry` → `Log Email Retry` → `Result Email Retry` / (false) `Row Skipped`

Each `Row …` Code node builds the one log row for its branch; each `Log …` node is an Execute
Workflow call to `kofi-090-workflow-log` with `onError: continueRegularOutput`. The `Result …`
nodes read nothing from the log call, so a logger that is down changes neither the mail nor the
answer.

- `Should Email?` — `body.outcome === 'pending'` (a replay is included: the claim decides whether the
  email is still unsent). Any other outcome (`no_email`, `ignored:*`) is logged and answered `ok`.
- `Claim Email Send` — Code node (`code/claim-email-send.js`). `POST`s `{ kofi_transaction_id }` to
  `KOFI_010_EMAIL_CLAIM_URL` with the bearer and returns `{ ...input, claim, attempt, recipient, amount, claimStatus,
  claimError }`, where `claim` is `granted`, `sent`, `in_progress`, `not_claimable` or `error`. A granted
  answer must carry the stored `recipient` and `amount`; without either it is treated as an error rather than
  sending to a field from the replayed delivery. It never throws; a transport or Worker failure becomes
  `claim: 'error'`.
- `Claim Granted?` — `claim === 'granted'`.
- `Claim Retryable?` — `claim === 'in_progress' || claim === 'error'`; those return
  `{ respond: 'email_retry' }` so the caller answers Ko-fi `500` and the retry is meaningful. `sent`
  and `not_claimable` return `{ respond: 'ok' }`.
- `Fetch Donation Code` — `POST`s `{ kofi_transaction_id: delivery.kofiTransactionId }` to
  `KOFI_010_CODE_URL` with `Authorization: Bearer $env.KOFI_010_CODE_TOKEN`, retrying once on a 5xx
  inside the node. Returns `{ delivery, attempt, recipient, amount, code, codeStatus, codeError, attempts }`,
  carrying the stored recipient and amount forward; a
  still-failed fetch sets `code: null`, `codeStatus: 'unavailable'` and the reason in `codeError` so
  the email still goes out and the log records why.
- `Render Claim Email` — Code node (`code/render-claim-email.js`). Builds `emailSubject` and
  `emailHtml` in the same branded inline-styled shell as `packages/core/src/mail-templates/shared.ts`
  and `palette.ts`, escapes every dynamic value, formats the stored `amount` to two decimals, and returns the
  input fields plus `emailSubject`/`emailHtml`. It fails closed if the stored `recipient` or `amount` is
  missing, and reads the delivery only for `emailHint` (see "The email"). The redeem code appears only in
  the HTML body slip, never in the subject, logs or console.
- `Send Claim Email` — Gmail, HTML (`emailType: html`) with `appendAttribution: false`, sending
  `{{ $json.emailSubject }}` and `{{ $json.emailHtml }}` to `$json.recipient`.
  `onError: continueErrorOutput`: a Gmail failure takes the error output to `Mark Email Failed`.
- `Mark Email Sent` — Code node (`code/mark-email-sent.js`). `POST`s `{ kofi_transaction_id,
  attempt }` to `KOFI_010_EMAIL_SENT_URL` (one retry on a transient failure) and returns
  `{ delivery, attempt, marked, markStatus, markError }`. It never throws; `marked: false` is logged
  and the branch still returns `{ respond: 'ok' }` because the message is already out.
- `Mark Email Failed` — Code node (`code/mark-email-failed.js`). `POST`s `{ kofi_transaction_id,
  attempt }` to `KOFI_010_EMAIL_FAILED_URL` and passes the Gmail error through as `gmailError` for
  the log row. It never throws; the branch returns `{ respond: 'email_retry' }`, so the caller's answer
  makes Ko-fi retry.
- `Result OK`, `Result Email Retry` — one-line Code nodes returning the terminal item `{ respond:
  'ok' | 'email_retry' }`. A run that crashes returns none, and the caller treats that as a failure.

## Logging

n8n execution storage is off (`saveDataSuccessExecution`/`saveDataErrorExecution: none`, manual
execution saving and progress off, and the stack's `EXECUTIONS_DATA_SAVE_*` env pinned off), because
raw deliveries carry secrets and `console.error` only reaches container logs. Every terminal outcome
writes one row to `workflow_log` through `kofi-090-workflow-log` (the table is created by
`infra/postgres/01-workflow-log.sql`), under `workflow = 'kofi-010-donation-email'`. This workflow
keeps no static data or other state between executions; `check-workflow-layout.py` fails one that
does.

| stage | when | outcomes | level |
|---|---|---|---|
| `decision` | Worker accepted but no email sent (replay, `ignored:*`, `no_email`, already sent, not claimable) | Worker outcome, replay as `pending_replay`, `email_already_sent`, `email_not_claimable` | `info` |
| `email` | claim in progress or claim call failed | `email_in_progress`, `email_claim_failed` | `error` |
| `email` | after Gmail send | `email_sent`, `email_sent_without_code`, `email_sent_state_unmarked` | `info` / `warn` |
| `email` | Gmail error output | `email_failed` | `error` |

A Worker failure is logged by `kofi-060-worker-record` (`forward`); the route and the result of the
whole delivery are logged by the type workflow (`route`, `result`) and the intake (`parse`, `intake`,
`handoff`). Columns: `logged_at`, `workflow`, `execution_id`, `stage`, `level`, `kofi_transaction_id`,
`message_id`, `outcome`, `detail` (jsonb) and `error`. `detail` carries the diagnostic fields: HTTP
status and Worker body, `created`, `amount`, `codeStatus`/`codeError`/`attempts`, claim state and
attempt, Gmail message id or error message. **Never logged:** the redeem code, any token, the
donor's email address or name (only `emailPresent: boolean`). The code-fetch failure reason is safe;
the code itself never leaves its two nodes.

Query it on node1:

```sh
docker compose exec -T postgres psql -U n8n -d n8n -c \
  "SELECT logged_at, workflow, stage, level, outcome, kofi_transaction_id, detail, error
     FROM workflow_log ORDER BY logged_at DESC LIMIT 20;"
docker compose exec -T postgres psql -U n8n -d n8n -c \
  "SELECT logged_at, workflow, stage, outcome, detail, error FROM workflow_log
    WHERE kofi_transaction_id = '<transaction id>' ORDER BY logged_at;"
```

A delivery with **no row at all** means the execution died before any log call, or the logger
`kofi-090-workflow-log` was down or unpublished (a down logger loses rows and changes nothing else);
check `./scripts/workflows.sh status` first.

## The email

Subject: "Your Ko-fi donation to Eisora", the same for every route (the tier name never goes in a
subject or a header). Body: a branded HTML card matching every Eisora template (desk background,
centered 560px paper card, manila `Eisora` band, red pen rule, serif body) with inline styles only (no
`<style>` block, no CSS variables). It states the amount in USD from the stored payment row; when the code was fetched, the
instruction to enter the code on the payments page at `KOFI_010_DASHBOARD_URL` and the code itself on
a monospace slip at the bottom; when the fetch failed, it says the code could not be included and asks
the donor to reply. It ends with the boost doubling the daily allowance and request pace for thirty
days from the day it is linked.

The one thing a route changes is the noun, chosen from `delivery.emailHint.kind`, which the type
workflow sets inside the delivery object (not inside the forwarded body):

| route | `kind` | the sentence |
|---|---|---|
| `kofi-020-tip`, `kofi-070-other-type`, or no hint | `tip`, `other` | Your donation of $3.00 is ready to claim. (today's text, unchanged) |
| `kofi-030-monthly` | `monthly` | Your monthly support of $3.00 is ready to claim. |
| `kofi-040-membership` | `membership` | Your Bronze membership of $5.00 is ready to claim. |

The tier name is text a supporter typed on Ko-fi, so `Render Claim Email` treats it as hostile:
control and format characters (including line breaks) become spaces, whitespace collapses, it is cut
to 60 characters, and it is HTML-escaped like every other value. A tier that is empty after cleaning
reads "Your membership of …". An unknown `kind` is ignored and the donation text is used.

## Secret handling and n8n execution storage

The raw Ko-fi delivery carries `verification_token` and the donor's address, and the rendered email
carries the live redeem code. n8n's execution storage is therefore off at three layers:
`compose.yaml` pins `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `EXECUTIONS_DATA_SAVE_ON_ERROR=none`
and `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false`; this workflow's `settings` sets
`saveDataSuccessExecution` and `saveDataErrorExecution` to `none`, with `saveManualExecutions` and
`saveExecutionProgress` false; `check-workflow-layout.py` fails a workflow that re-enables any of
them, uses n8n static data, or whose Log node reads `verification_token`, `from_name` or a bare
`code`. A normal run leaves no `execution_data` or `execution_entity` row. Diagnostics live in
`workflow_log`, which stores only `codeStatus`/`codeError`, `emailPresent` and other safe facts —
never the code, token or donor's address. The Worker's email state columns hold only the status,
attempt count and timestamps, never the address, code or token. A host that ran an earlier revision
can still hold old execution rows; purge them once after deploying this revision (command in
`docs/operations/01-deployment.md`).

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# import disarms every workflow; republish in order (docs/operations/01-deployment.md) and confirm
./scripts/workflows.sh status      # every row must read armed
```

On a fresh host apply the log table before the first delivery:

```sh
docker compose exec -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql
```
