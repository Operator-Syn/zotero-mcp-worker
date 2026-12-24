# kofi-010-donation-email

Ko-fi's webhook lands here instead of directly on the Eisora Worker. The workflow forwards the
delivery to the Worker so the payment is recorded, and emails the donor a claim notice through
Gmail when the Worker says the delivery created a new qualifying donation.

## Why it exists

Ko-fi allows one webhook URL per page. Pointing it at the Worker recorded the payment but told the
donor nothing: the claim model (#288) needs no code mailed, and the donor only finds the claim on
the dashboard if they think to open it. This workflow adds the one donor-facing email the claim
model wants — "your donation is ready to claim" — without touching Mailjet's allowance and without
minting a secret.

It is not a second source of truth. The Worker still verifies Ko-fi's `verification_token`,
classifies the payment (type, USD, the $1.25 floor, a usable email), and is the mutex on
`kofi_transaction_id`. The workflow only reads the Worker's answer:

| Worker answer | Workflow does |
|---|---|
| `200 { received: true, outcome: 'pending', created: true }` | sends the claim email, answers `200 { received: true }` |
| `200 { ..., outcome: 'pending', created: false }` (replay) | no email, answers `200 { received: true }` |
| `200 { ..., outcome: 'no_email' \| 'ignored:*' }` | no email, answers `200 { received: true }` |
| anything else (401, 400, 413, 500, network) | answers `500 { error: 'worker_failed' }` so Ko-fi retries |

The email is best-effort: `Send Claim Email` is set to continue on error so a Gmail failure is
recorded in the execution log and Ko-fi still gets `200` (the donation is recorded; the donor can
still claim on the dashboard).

## Prerequisites

| credential | type | used by |
|---|---|---|
| `Eisora Gmail` | `gmailOAuth2` | `Send Claim Email` |

Create it in the n8n UI over NetBird — see `docs/operations/01-deployment.md`. The `From:` is
`operator.synaciel@gmail.com`, the account the credential authenticates, and n8n's Gmail OAuth2
credential grants read/modify on that mailbox.

## Environment

`KOFI_010_WORKER_URL` (the Worker's `/kofi/webhook`) and `KOFI_010_DASHBOARD_URL` (the statement
page where the donor claims). Copy `.env.example` to `.env` beside this README on the host; both
are public URLs, no secrets.

## Nodes

`Ko-fi Webhook` → `Parse Delivery` → `Malformed?` → (true) `Respond 400` / (false) `Forward to
Worker` → `Worker Accepted?` → (false) `Respond Retry` / (true) `Should Email?` → (false) `Respond
OK` / (true) `Send Claim Email` → `Respond OK`

- `Ko-fi Webhook` — POST `/webhook/kofi`, `responseMode: responseNode`. Ko-fi sends
  `application/x-www-form-urlencoded` with one `data` field holding JSON.
- `Parse Delivery` — decodes `data`, keeps the payload re-encoded as `data=<encoded>` so the Worker
  receives the same fields, and reads the recipient and amount for the email. Malformed bodies
  answer `400 { error: 'malformed_body' }`, like the Worker.
- `Forward to Worker` — posts the form body to `KOFI_010_WORKER_URL` and returns
  `{ status, body, delivery }`; a non-200 never throws here.
- `Should Email?` — `body.created === true && body.outcome === 'pending'`.
- `Send Claim Email` — Gmail, plain text, `appendAttribution: false`, the amount formatted to two
  decimals, the dashboard URL from `KOFI_010_DASHBOARD_URL`.

## The email

Subject: "Your Ko-fi donation to Eisora". Body: the amount in USD, the dashboard link, that the
donor signs in with the email they used on Ko-fi (or enters it in the Ko-fi email field if they
gave with a different address), and that the boost doubles the daily allowance and request pace for
thirty days from the day it is linked. No code, no secret: the claim is the email match.

## Running it

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
# then publish/activate in the UI; ./scripts/workflows.sh status must read armed
```
