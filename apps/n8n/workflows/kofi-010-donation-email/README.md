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

The email is best-effort: `Send Claim Email` is set to continue on error so a Gmail failure is
recorded in the execution log and Ko-fi still answers `200` (the donation is recorded; the donor can
still claim on the dashboard).

If the code fetch fails after its one retry, the email is still sent without the code paragraph and
the failure is logged with `console.error`; a recorded donation never loses its email.

## Prerequisites

| credential | type | used by |
|---|---|---|
| `Eisora Gmail` | `gmailOAuth2` | `Send Claim Email` |

Create it in the n8n UI over NetBird — see `docs/operations/01-deployment.md`. The `From:` is
`operator.synaciel@gmail.com`, the account the credential authenticates, and n8n's Gmail OAuth2
credential grants read/modify on that mailbox.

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

`Ko-fi Webhook` → `Parse Delivery` → `Malformed?` → (true) `Respond 400` / (false) `Forward to
Worker` → `Worker Accepted?` → (false) `Respond Retry` / (true) `Should Email?` → (false) `Respond
OK` / (true) `Fetch Donation Code` → `Send Claim Email` → `Respond OK`

- `Ko-fi Webhook` — POST `/webhook/kofi`, `responseMode: responseNode`. Ko-fi sends
  `application/x-www-form-urlencoded` with one `data` field holding JSON.
- `Parse Delivery` — decodes `data`, keeps the payload re-encoded as `data=<encoded>` so the Worker
  receives the same fields, and reads the recipient and amount for the email. Malformed bodies
  answer `400 { error: 'malformed_body' }`, like the Worker.
- `Forward to Worker` — posts the form body to `KOFI_010_WORKER_URL` and returns
  `{ status, body, delivery }`; a non-200 never throws here.
- `Should Email?` — `body.created === true && body.outcome === 'pending'`.
- `Fetch Donation Code` — `POST`s `{ kofi_transaction_id: delivery.kofiTransactionId }` to
  `KOFI_010_CODE_URL` with `Authorization: Bearer $env.KOFI_010_CODE_TOKEN`, retrying once on a 5xx
  inside the node. Returns `{ delivery, code }`; a still-failed fetch logs with `console.error` and
  returns `code: null` so the email still goes out.
- `Send Claim Email` — Gmail, plain text, `appendAttribution: false`, the amount formatted to two
  decimals, the dashboard URL from `KOFI_010_DASHBOARD_URL`, and the code paragraph when `$json.code`
  is present.

## The email

Subject: "Your Ko-fi donation to Eisora". Body: the amount in USD; when the code was fetched, the
formatted code and the instruction to enter it at the dashboard payments page
(`KOFI_010_DASHBOARD_URL`), with the email-claim path as the fallback sentence for a donor who gave
with a different address or lost the code; when the fetch failed, the existing email-claim sentence
alone. It ends with the boost doubling the daily allowance and request pace for thirty days from the
day it is linked.

## Accepted risk

The n8n execution data can hold the email containing a live redeem code. Successful runs save no node
data (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`), so the code is not retained for them; a failed run
keeps its data for the execution retention window (`EXECUTIONS_MAX_AGE_HOURS`, 168 hours by default),
which includes the code in the node input/output. That is accepted so a failed delivery stays
debuggable; the code is single-use and the donor is the mailbox's owner. Remember the code is a
bearer secret for the donation.

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# then publish/activate in the UI; ./scripts/workflows.sh status must read armed
```
