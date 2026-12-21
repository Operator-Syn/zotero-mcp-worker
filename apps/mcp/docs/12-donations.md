# Donations: the PayPal webhook

`POST /paypal/webhook` is the only unauthenticated route that grants a paid
benefit. Its credential is PayPal's signature, verified by postback before the
event is used. A verified `INVOICING.INVOICE.PAID` for a fully paid invoice
extends the tenant's boost by thirty days; a refund is recorded and never
shortens it.

The route sits beside `/connect` and `/health` in `src/index.ts` and outside
the OAuth resource server and `TENANCY_MODE`, because PayPal sends no bearer
and no session. Code is `src/donations.ts`; the repository and invoice
arithmetic are `packages/core/src/donations.ts`, over migration
`packages/core/migrations/0008_donations.sql`.

## The order, which is the security property

1. All five signature headers must be present:
   `paypal-transmission-id`, `paypal-transmission-time`,
   `paypal-transmission-sig`, `paypal-cert-url`, `paypal-auth-algo`. Missing
   any is `400` and the body is not read at all.
2. A delivery whose `Content-Length` declares more than `MAX_EVENT_BYTES`
   (64 KiB) is `400 {error:'body_too_large'}` before the body is read, and the
   read itself is bounded: a body that declares no length, or understates the
   one it declares, is refused the moment the bytes it actually sends pass the
   cap. A measured invoice event is a few kilobytes, so the cap is headroom
   rather than a limit a real delivery meets. It exists because this route is
   unauthenticated until step 4: without it a caller holding no credential
   could make the isolate buffer and parse a body up to the platform's own
   request cap.
3. The raw body is read **once** and parsed **once**; that parsed object is the
   `webhook_event` sent to PayPal.
4. `POST {PAYPAL_API_BASE}/v1/notifications/verify-webhook-signature` receives
   the five header values, `PAYPAL_WEBHOOK_ID`, and the event. Its bearer is the
   token `src/paypal.ts` caches, not a mint of its own: one `client_credentials`
   `POST {PAYPAL_API_BASE}/v1/oauth2/token` (client id and secret in the `Basic`
   header) is reused for the lifetime the answer declares, less a 60-second
   margin, so a delivery costs one subrequest instead of two. The cache is keyed
   by API base and client id, an answer without a usable `expires_in` is reused
   for one minute rather than assumed to live, and a `401` from PayPal drops the
   token so the next delivery mints again. Only
   `verification_status === 'SUCCESS'` continues.
5. `recordIfNew` inserts PayPal's `event.id` before any side effect. A replay
   is `200` immediately.
6. The event is handled, its outcome is written, and the answer is `200`.

A failed postback, an oversized body, a malformed body, or a body that is not a
webhook event is `400` and changes no state. Everything PayPal may legitimately
deliver — a partial payment, an unknown tenant, a refund, an event this endpoint
does not handle — is `200`, because a `4xx` costs three days of retries.

`PAYPAL_API_BASE` is a plain var (`https://api-m.paypal.com`); the client id,
client secret and webhook id are Worker secrets. They are required bindings:
without them every delivery fails verification rather than being trusted.

## What grants

`INVOICING.INVOICE.PAID` grants only when the invoice names a known tenant **and**
`isFullyPaid(invoice)` is true: `status` is `PAID`, a total
and a paid amount are present, and paid >= total, compared as integers. PayPal
fires `PAID` for partial and pending payments too, so the status alone is not
enough. The grant is `TenantsRepository.recordBoost` plus one audit row:

```
action = donation_received, field = donation, actor_kind = system,
event_id = <PayPal event id>, amount = <money string>
```

The tenant is read from `detail.reference`, or its private twin `detail.memo`, and only
when the value starts with `eisora-tenant:` - a reference written for another purpose is
not a tenant. **PayPal's v2 invoice has no `custom_id` field.** The create call accepts
one and silently discards it, so an invoice named that way arrives with nothing to
identify the tenant: this was measured against a real sandbox invoice, which came back
`ignored:missing_tenant_reference` with the money taken. `invoiceTenantId` in
`packages/core/src/donations.ts` reads only those two fields; `custom_id` is not
consulted, and nothing writes one. The sending side is `scripts/donate.mjs`, which builds
both fields through `donationInvoice` in `packages/core/src/donations.ts`.

An unknown tenant, a reference naming no tenant, a partial or pending payment, and an
unhandled event type are recorded in `donation_events` as `refused:<reason>` or
`ignored:<reason>` and answer `200`.

`INVOICING.INVOICE.REFUNDED` writes `donation_refunded` and leaves
`tenants.boost_until` exactly as it was. A refund reverses money, not time the
tenant already spent under the boost; shortening it would also race the
expiry boundary the next admission reads. The same batch also moves the invoice
row from `paid` to `reversed` (#166, below).

A donation is not refundable: nothing in the product offers, requests or promises a refund. The
branch exists because PayPal can still reverse a payment after the fact (a dispute, a chargeback,
or the operator refunding from PayPal's side), and the row has to say so rather than keep reading
`paid`.

## Creating the invoice

`apps/mcp/scripts/donate.mjs` is the sending side of the reference. It builds the
payload with `donationInvoice`, creates a draft invoice, sends it to the donor, and
prints what it did. Run it from the repository root, where `@zmcp/core` resolves to
this workspace:

```sh
export PAYPAL_CLIENT_ID=...
export PAYPAL_CLIENT_SECRET=...
export PAYPAL_API_BASE=https://api-m.sandbox.paypal.com

bun apps/mcp/scripts/donate.mjs \
  --tenant tenant-a \
  --email donor@example.com \
  --amount 10.00
```

`--amount` is a plain decimal with at most two fractional digits, passed through as
the exact string given: never a number, an exponent, a sign or a thousands
separator. `--invoice-number` defaults to `EISORA-<epoch seconds>`. The script prints,
in order, the base URL and whether it is **sandbox or live**, the tenant and the
`eisora-tenant:<id>` reference, the invoice id, and the payer URL.

The reference is the whole grant. Both `detail.reference` and `detail.memo` are set to
`eisora-tenant:<tenant id>`; an invoice created without it is a donation that grants
nothing - PayPal records the money, the webhook answers
`ignored:missing_tenant_reference`, and the tenant's limits do not move. The invoice
id is taken from the create response's `self` link (`links[].href`, or the bare
`{"rel":"self","href":...}` object measured from the sandbox); PayPal sends no top-level `id`,
so a reader expecting one finds nothing. Both the script and the route parse that answer with
`invoiceIdFrom` and `recipientViewUrl` in `apps/mcp/src/paypal.ts`, so the two cannot drift.

`PAYPAL_API_BASE` decides which PayPal the script talks to, and the printed line says
which. Live creates a real invoice that a real person pays: only run it against
`https://api-m.paypal.com` when that is the intent. `--mark-paid` exists to drive a
sandbox delivery through the webhook by recording an external `CASH` payment; it
refuses to run unless the base is `https://api-m.sandbox.paypal.com`, so it can never
mark a live invoice paid.

The script mints its token with `POST /v1/oauth2/token`, a form-encoded
`grant_type=client_credentials` body and the client id/secret in HTTP Basic; a JSON
body is rejected `400 invalid_client`. Neither the secret nor the token is printed.

## Donating from a signed-in session

`POST /connect/donate` is the dashboard's donation entry point. Its body is one field:

```json
{ "amount": "25.00" }
```

The tenant and the email are not in the body, by design. The route resolves the account from
the same `connect_session` cookie the rest of `/connect` uses
(`AUTH.validateConnectSession`), reads the tenant with the tenant gate's lookup and the address
from `accounts.email`, and puts those into the invoice. A body carrying an `email` or a `tenant`
is **ignored, not honoured**, and never reaches PayPal: an endpoint that mails a PayPal invoice
to an arbitrary address on a stranger's click is a spam cannon wearing the business name.

`amount` is a plain decimal with at most two fractional digits, between `DONATION_MIN_AMOUNT`
(`1.25`) and `DONATION_MAX_AMOUNT` (`500.00`), compared as integers in millionths, never as
floats. Anything else — a number, an exponent, a sign, a third decimal place, an amount under
the floor or over the ceiling — is `422` with `{"error": "..."}`. The payload comes from
`donationInvoice` in `@zmcp/core`, so `detail.reference` carries `eisora-tenant:<tenant id>`,
the same field the webhook reads.

The floor is deliberately low (owner, 2026-12-21): a donation is a thank-you, and the
benefit is the same whatever is given, so the amount is not a price and a low floor
refuses nobody who wants to give. It costs the donor at the bottom of the range —
PayPal's fixed fee takes roughly 40% of $1.25, leaving about seventy cents — and that
is theirs to decide, recorded here so a later reader does not read the floor as an
oversight and raise it.

The answer is the invoice, its amount, and the URL the donor pays at:

```json
{
  "invoiceId": "INV2-...",
  "amount": "25.00",
  "payUrl": "https://www.sandbox.paypal.com/invoice/p/#...",
  "reused": false
}
```

`payUrl` is read back from the invoice (`detail.metadata.recipient_view_url`, or a `payer-view`
link): the create and send answers do not carry it. An invoice the customer cannot reach is a
failure, so no payer URL is `502`. Any PayPal failure is `502` with
`{"error": "paypal_unavailable"}`, and PayPal's `debug_id` is logged — never the token, never the
response body.

The route resumes before it creates. If the tenant already has a `pending` row with the same
amount created within `DONATION_RESUME_WINDOW_MS` (15 minutes), it reads that invoice back and
answers it with `reused: true` instead of creating another, so a double-click is one invoice; that
resume charges the bucket nothing. A row whose id starts with `reserve:` is an invoice still being
created, not one to read back, so a second click that meets one is `429` with `Retry-After: 2`.

A **new** invoice is paced and capped before PayPal is called. It costs one charge from the
tenant's own rate bucket (`consumeRate`, with `effectiveLimits`, before PayPal is called); a
refusal is `429` with `Retry-After` set to the bucket's wait. It also needs a place in the tenant's
pending set: `DONATION_RESERVE` inserts a row with a `reserve:` id only while the tenant holds
fewer than `DONATION_PENDING_LIMIT` (5) `pending` invoices whose `expires_at` is still ahead, so
the count and the insert are one statement and two requests cannot both take the last place. A
refusal is `429` whose `Retry-After` is the wait until the oldest `pending` invoice lapses, since
paying one frees a place sooner. Both refusals reach neither PayPal nor the tenant's address.

The place is taken before the invoice exists and renamed, not replaced, once the send is
confirmed: `DONATION_FINALIZE` updates the `reserve:` row to PayPal's invoice id, so the pending
count never dips between the two; the recorded row names its invoice only after the send is
confirmed. A failed attempt gives its place back (`DONATION_RELEASE` deletes the reserved row)
when the row was never renamed; a row that did become the invoice's keeps it, because the payer's
invoice exists. A crash before either leaves an orphan: a `pending` `reserve:` row holding a place
until its `expires_at` passes, counted against `DONATION_PENDING_LIMIT`, refused a read-back as
above, and filtered out of the payment history.

This route grants nothing. The boost is still extended only by `POST /paypal/webhook` when a
fully paid invoice arrives.

### `pending` means unpaid

That webhook is also the one writer that moves a row. A fully paid delivery runs
`UPDATE donation_invoices SET status = 'paid' WHERE invoice_id = ? AND status = 'pending'` in the
same `db.batch` as the boost grant, with the invoice id read from the delivery's own
`resource.invoice.id`, so the grant and the invoice's state cannot disagree. The `status = 'pending'`
guard makes a replay a no-op and leaves a `cancelled` row alone; the boost's `MAX` arithmetic is
unchanged, so a replay cannot double-grant. A partial payment, an unknown tenant, a refund and an
unhandled event type mark nothing. A paid delivery for an invoice this service never sent still
grants; the UPDATE matches no row.

Why it exists (#164): until this transition, `status` stayed `pending` forever, so inside
`DONATION_RESUME_WINDOW_MS` a second donation of the same amount was handed the invoice that was
already paid, and PayPal showed a page with $0.00 due. `DONATION_RESUME_WINDOW_MS` now gates only
genuinely unpaid invoices. Migration `0011`'s comment still says the webhook does not write
this table; migrations are append-only, so that sentence is left as history.

### What the row says now (#161, #166, migration `0018`)

`0018_donation_invoices_currency_and_state.sql` rebuilt the table, as `0017` rebuilt the audit's,
because SQLite cannot alter a CHECK. Three things changed and every row was copied:

- `currency` (`NOT NULL DEFAULT 'USD'`): the currency the amount was charged in. The code writes it
  from `DONATION_CURRENCY` in `@zmcp/core`, the same constant the invoice payload uses, so the Worker
  types no currency literal. Existing rows read `USD` because they were. An amount is never converted
  back to dollars for storage, and nothing sums across currencies.
- `paid_at` (epoch milliseconds, `NULL` until cleared): written by the paid delivery in the **same
  statement** as `status = 'paid'`, still guarded by `status = 'pending'`, so a row is never paid
  without its instant. Rows that were already `paid` before `0018` keep `NULL`; nothing invents one.
- `status` is `pending`, `paid`, `reversed` or `cancelled`. `reversed` is something PayPal did.
  `markReversed` moves a row **only** from `paid`, so a reversal can never apply to an unpaid
  invoice, a replay is a no-op, and a reversed row cannot be marked paid again (`markPaid` needs
  `pending`). Only the webhook writes it, on `INVOICING.INVOICE.REFUNDED`, in the same batch as the
  `donation_refunded` audit row. A failure of that batch is logged and the `200` stands, like every
  audit write here: the event is already recorded, so a PayPal retry would be skipped as a replay.

The boost is untouched by a reversal, so a `reversed` row still carries the thirty days it bought.
Apply `0018` to the remote database by hand (`packages/core/docs/01-schema-and-migrations.md`); the
deployed Worker must not run ahead of it, because its insert names the new column.

## How an unpaid invoice ends (#182, migration `0019`)

Nothing used to end an unpaid invoice: `pending` moved only when a delivery arrived, and no
payment means no delivery, so an abandoned attempt read "Waiting at PayPal" for ever. An invoice
here is a checkout link, not a bill, and the email PayPal sends is a courtesy copy of the same link.
So it expires.

**The lifecycle, and who writes each move:**

```text
created ──send confirmed──▶ pending ──paid delivery──────▶ paid ──refund delivery──▶ reversed
                              │
                              └──expired and PayPal cancelled it──▶ cancelled
```

| Move                    | Writer                                                                             | Guard                                      |
| ----------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| created → `pending`     | `POST /connect/donate`: reserved before the send, renamed after PayPal confirms it | duplicate id is a conflict                 |
| `pending` → `paid`      | `POST /paypal/webhook`, batched with the grant                                     | `status = 'pending'`                       |
| `paid` → `reversed`     | `POST /paypal/webhook`, `INVOICING.INVOICE.REFUNDED`                               | `status = 'paid'`                          |
| `pending` → `cancelled` | the 15-minute sweep (`scheduled`), only after PayPal cancelled                     | `status = 'pending' AND expires_at <= now` |

`paid`, `reversed` and `cancelled` are final. `cancelled` means one thing: **expired unpaid**. It
bought no days, and the statement says "Expired unpaid." with `days: 0`.

- **`expires_at`** is `created_at + DONATION_INVOICE_TTL_MS` (24 hours), written with the row. Rows
  that were `pending` when `0019` ran were backfilled with the same sum; every other row is `NULL`,
  because an expiry only means something for an unpaid invoice. `0019` is an `ALTER TABLE ... ADD
  COLUMN`, not `0018`'s rebuild: the column is nullable and no CHECK changes.
- **The resume refuses an expired invoice at once.** `DONATION_INVOICE_SQL.pending` carries
  `AND expires_at > now`, so a stale link is never handed back in the quarter hour before the sweep.
  The 15-minute resume window is still a separate, shorter rule.
- **PayPal shows the deadline too.** The invoice is created with `payment_term`
  `DUE_ON_DATE_SPECIFIED` and `due_date` the UTC date of `expires_at` (PayPal takes a date, not an
  instant, so the page says the day and the sweep owns the exact hour). If PayPal refuses the term
  (400/422) the route logs it and creates the invoice with `DUE_ON_RECEIPT`; a missing due date must
  not stop a donation, and the sweep closes the invoice at 24 hours either way.
- **The sweep** (`src/donation-expiry.ts`, called by `scheduled` in `src/index.ts`, cron
  `*/15 * * * *` in `wrangler.jsonc`) takes at most 50 expired `pending` rows, oldest first, and for
  each asks PayPal to cancel (`POST /v2/invoicing/invoices/{id}/cancel`, no notification) and only then marks
  the row. A failure on one row is logged and the batch goes on. A PayPal refusal leaves the row
  `pending` for the next pass. A 404 or 422 is ambiguous (already cancelled, or already paid with the
  webhook late), so the sweep reads the invoice back and marks the row only if PayPal says `CANCELLED`.
  A payment that lands between the cancel and the write wins: the guarded `UPDATE` moves nothing.
  A paid or reversed row is never selected.

Apply `0019` to the remote database by hand **before** the Worker that inserts `expires_at` is
deployed (`packages/core/docs/01-schema-and-migrations.md`): the insert names the new column.

## Reconciling invoices paid before the webhook wrote them (#179)

Every invoice created before #164 is still `pending`, because nothing marked it paid, and the statement
then calls money somebody sent "Waiting at PayPal". `apps/mcp/scripts/reconcile-donations.mjs` asks PayPal,
the only authority, and brings D1 into agreement. It is run by a person, never by the Worker or CI.

**When to run it.** Once after #164 for the old rows, and again whenever a donor says they paid and the
statement disagrees (a webhook that never arrived looks exactly like this). Start with no flags beyond
`--remote`: that is a dry run.

**What it does, per `pending` row** (`--since <ISO date>` and `--tenant <id>` narrow the set), reading
`GET /v2/invoicing/invoices/{id}` through `src/paypal.ts`:

| PayPal says                                                                                                                                               | The script                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `PAID` or `MARKED_AS_PAID`, paid in full (`isFullyPaid`)                                                                                                  | marks the row `paid`, `paid_at` from PayPal's newest `payment_date` (NULL if it sends none) |
| `CANCELLED`, `EXPIRED`                                                                                                                                    | nothing; the expiry sweep owns that move                                                    |
| `SENT`, `UNPAID`, `DRAFT`, `SCHEDULED`, `PARTIALLY_PAID`, or `PAID` but not in full                                                                       | nothing; still open                                                                         |
| a 404, any other HTTP failure, an unreadable body, a status it has no rule for (`REFUNDED`...), or an invoice whose tenant reference names another tenant | nothing; reported `UNKNOWN`, and the exit code is `1`                                       |

**What it will not do.**

- **Write without `--apply`.** The dry run prints the plan, the counts and the missing-boost prediction,
  and sends only `SELECT`s. `--remote` is required for the deployed database, and every run says which
  database it used.
- **Grant.** The only write is `DONATION_INVOICE_SQL.markPaid`, the webhook's own statement, with its
  `WHERE status = 'pending'` guard, so the script and a late delivery cannot both write. It is checked by a
  read-back; a row someone else settled in the meantime is reported `SKIPPED`, not counted.
- **Stop on one bad row.** A PayPal or D1 failure on a row is reported, the run goes on, and the exit code
  is `1` at the end.
- **Print a credential.** `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` and `PAYPAL_API_BASE` come from the
  environment, exactly as for `donate.mjs`.

**The boost may be missing.** The issue's premise is that the webhook already granted the boost. For a
paid invoice whose webhook never arrived that is false, and a silent `paid` mark would hide the one fact
somebody has to act on. After marking, the script lists every newly paid row with **no `donation_events`
row of `outcome = 'granted'`** for that tenant and amount received between the invoice's creation and its
lifetime end (the later of `expires_at` and `paid_at`, plus an hour of slack). Each is named with "the
donor paid and the boost is MISSING"; a human then grants by hand or refunds out of band. `donation_events`
holds no invoice id, so the match is by tenant, amount and time, and one delivery is handed to one invoice
only (invoices already `paid` or `reversed` draw first, then the rows this run marks, oldest first). A
doubtful match errs towards listing. The list does not change the exit code.

**What is not verified.** The invoice read shape was measured against the sandbox through `paypal.ts` only.
A live invoice might carry `payments.transactions[].payment_date` as a date without a time (taken as UTC
midnight), omit it (the row is marked with `paid_at` NULL), or word a status this script has no rule for
(reported `UNKNOWN`, nothing written). The script has never been run against the deployed database or live
PayPal by its author.

Tests: `apps/mcp/tests/reconcile-donations.test.ts`, against the real migrations and a stubbed PayPal.

## Reading the history: `GET /connect/payments` (#168)

The customer's own list of donations, for the statement page. Same session as every Connect
route: the tenant is the one `AUTH.validateConnectSession` names, and a `tenant` in the query is
never read. It selects only what the row holds (invoice id, amount, currency, status, `created_at`,
`paid_at`) and shapes it:

```json
{
  "payments": [
    {
      "invoiceId": "INV2-...",
      "amount": "10.00",
      "currency": "USD",
      "status": "paid",
      "createdAt": 1766300000000,
      "paidAt": 1766300060000,
      "days": 30
    }
  ],
  "nextCursor": null
}
```

- **Order and paging.** Newest first. `limit` defaults to 25 and is capped at 100; `before` is an
  exclusive `createdAt`. `nextCursor` is the last row's `createdAt` as a string when an older row
  exists, otherwise `null`; the route reads one row past the page to know. `createdAt` and `paidAt`
  are epoch milliseconds, numbers. A cursor on `createdAt` alone cannot split two rows of one
  tenant created in the same millisecond; an invoice is a PayPal round trip, so that does not arise.
- **`days`.** `BOOST_DURATION_DAYS` for `paid` and for `reversed` (it was paid, and a reversal
  shortens nothing), `0` for `pending` and `cancelled`.
- **Who may read.** Any signed-in account, suspended or not: money is not a reason to hide the record.
  Signed out is `401`; an account with no tenant, or a tenant with no invoices, is `200` with an empty
  list.
- **What it never carries.** No payer, funding source, address or fee, and no total. Summing money would
  have to name a currency, and a running figure reads as a balance when a donation buys time.

### One transaction: `GET /connect/payments/{invoiceId}` (#170)

The receipt's source. The invoice id is the one PayPal assigned; the route invents no number. The row is
selected with the session's tenant and the id both bound, so another tenant's invoice, an unknown id and
a malformed one are one `404`, never `403`. The answer is a row of the list and nothing more:

```json
{
  "invoiceId": "INV2-...",
  "amount": "10.00",
  "currency": "USD",
  "status": "paid",
  "createdAt": 1766300000000,
  "paidAt": 1766300060000,
  "days": 30
}
```

There is no boost end. `boost_until` is the account's, and after a second donation it is not a fact about
this transaction; the receipt says the days this one added. A `pending` or `cancelled` row is answered
too, with `days: 0`, because the page needs the status to say why it has no receipt: only `paid` and
`reversed` get one.

## Idempotency

`donation_events.event_id` is PayPal's `event.id` as the primary key.
`recordIfNew` is one `INSERT ... ON CONFLICT DO NOTHING` and returns whether
this delivery created the row. The row is inserted before the boost and the
grant outcome is written after it, so a crash between the two cannot grant
twice; a retry sees the existing row and does nothing. The same event
delivered twice is one boost, one audit row and two `200`s.

## Refusal shapes

The endpoint's JSON is only `{"received": true}` on `200` and `{"error":
"..."}` on `400`. Refusals of a verified event are not HTTP errors; their
reason is the `donation_events.outcome`:

| Outcome                            | Meaning                                            |
| ---------------------------------- | -------------------------------------------------- |
| `granted`                          | A fully paid invoice extended the boost            |
| `refused:not_fully_paid`           | `PAID` event, but paid < total                     |
| `refused:unknown_tenant`           | The reference names no tenant                      |
| `ignored:missing_tenant_reference` | No `eisora-tenant:` reference on the invoice       |
| `ignored:refund`                   | Refund recorded; boost unchanged                   |
| `ignored:unknown_tenant`           | Refund naming a tenant this database does not know |
| `ignored:unsupported_event`        | Any other event type                               |

## Tests

`apps/mcp/tests/donations.test.ts` drives the real Worker with PayPal stubbed
at global `fetch`; the configured base in tests is `api-m.paypal.test`, so a
missed stub fails on DNS rather than reaching the real API. It covers the
grant, the replay, bad verification, a missing header, a partial payment, an
unknown tenant and a missing tenant reference, a refund, the audit row's contents, an
ignored event type, and that the postback carries the parsed event.
`packages/core/tests/donations.test.ts` covers the repository, the invoice
arithmetic (including both `payments` shapes PayPal returns), and `donationInvoice`:
the tenant round trip through `invoiceTenantId`, the amount kept as an exact string,
the decimal validation, and that no payload value is a coerced number. The `.mjs`
command is exercised by hand against the sandbox, not by a stubbed `fetch`.

## What the donor is told

Today: `/connect/usage` answers `boostUntil`, and `UsagePanel` prints the day the boost ends and how many
days are left while it is live, `Donor boost ends today.` on its last day, and
**`Boost ended on <date>. Limits are back to the base rate.`** once it has lapsed (issue #110). A tenant
that was never boosted sees no line, and that absence is deliberate: "never donated" and "donated, and it
has run out" are different facts, and only the second is worth a sentence. The line is recomputed from
the panel's clock, so it turns over while the tab is open without another request. Nothing clears
`boost_until` when the boost expires (`recordBoost` is the only writer), so the stored fact never goes; the
**sentence about it does**. It shows for a week after the end — `BOOST_ENDED_VISIBLE_MS` in
`apps/dashboard/src/lib/allowance.ts`, inclusive at exactly seven days — and then the panel says nothing at
all, so a lapsed tenant reads exactly like one that never donated (issue #128). The trade is recorded rather
than assumed: the week is the window in which the drop in limits is news and worth explaining, and after it a
sentence about a donation from months ago answers nothing on the screen. Because every line is derived from
`boost_until`, a second donation moves it forward and the sentence, the thank-you note, the `2x` chip and a
fresh week/three-day/day notice cycle all come back with no marker of their own.

What a donation bought is, however, no longer stated anywhere on the page: the panel shows the share of
a limit it never prints, so a boosted tenant sees `16% used` of a doubled allowance with only an end
date for context. That is a gap for #28, not a property of this display.

Shipped (#28): a notice **one week**, **three days**, and **on the day** the boost ends, on both
surfaces — the dashboard's end date and days left (#110), and the tool result's `BOOST_NOTICE_WINDOWS`
sentence on the first successful call after a window is crossed (#109, PR #144), because customers are in
the tools far more than in the dashboard. The Worker says nothing about a boost that has already ended
(`crossedBoostThresholds` returns nothing), which is why the ended sentence above belongs to the panel alone. The rules that make it a notice rather than spam, and the shared
mechanism the allowance thresholds (#113, #115, #116) will reuse:

- one notice per threshold per boost, keyed by the `boost_until` it belongs to, so a new donation is a
  new cycle and a replay announces nothing twice;
- a tenant who returns after crossing all three thresholds gets **one** sentence — the most urgent —
  with the rest recorded as announced;
- never on a refusal or an error: a `429` already carries `resetAt`, and a warning inside bad news is
  noise;
- a failed notice write never fails the call.
