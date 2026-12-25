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
   `verification_status === 'SUCCESS'` continues. Before the postback, a
   `paypal-transmission-time` that does not parse or lies more than 24 hours ahead
   is `400 {error:'invalid_transmission_time'}`; an old time is not refused,
   because PayPal re-sends a failed delivery with its original time. Postbacks are
   budgeted per isolate (`VERIFY_BUDGET` 60 per 60 seconds) and per client address
   (`VERIFY_BUDGET_PER_CLIENT` 20, from `CF-Connecting-IP`), the client budget spent
   before the shared `all` budget; a delivery over budget is `429 {error:'rate_limited'}`
   with `Retry-After: 60`, because PayPal retries a non-2xx delivery. A definite
   answer (`true` or `false`, never a 401 or network failure) is cached per isolate
   for 5 minutes (at most 512 entries), keyed on the headers plus a SHA-256 of the
   exact body, so an identical replay costs no postback and a forged body under a
   real signature never reuses a `SUCCESS`.
5. The event is claimed in `donation_events` with a 60-second lease
   (`DONATION_EVENT_LEASE_MS`): a replay is `200` immediately, and an outcome-less
   claim whose Worker died is taken over after the lease. A PAID that grants
   claims, moves the invoice, extends the boost and writes its outcome in one
   `db.batch`; a refund writes its reversal fact in the refund's own batch (#383,
   #385).
6. The event is handled, its outcome is written, and the answer is `200`.

A failed postback, an oversized body, a malformed body, or a body that is not a
webhook event is `400` and changes no state. Everything PayPal may legitimately
deliver — a partial payment, an unknown tenant, a refund, an event this endpoint
does not handle — is `200`, because a `4xx` costs three days of retries.

`PAYPAL_API_BASE` is a plain var and its committed value is the **live** base
(`https://api-m.paypal.com`); the client id, client secret and webhook id are
Worker secrets from the live REST app, and the webhook is the one registered
for `https://zotero-mcp.syn-forge.com/paypal/webhook` on that same app, with
`INVOICING.INVOICE.PAID` and `INVOICING.INVOICE.REFUNDED` subscribed. They are
required bindings: without them every delivery fails verification rather than
being trusted.

**Live and sandbox do not mix, and the order is the safety property (issue
#189).** The sandbox base refuses live credentials and the live base refuses
sandbox ones, as a `502` from the OAuth call; the webhook id is per app and
per environment, so a delivery verified against the wrong one is refused. So
the three secrets and the registered webhook are set for the live app first,
and only then is `PAYPAL_API_BASE` flipped. A local `wrangler dev` run that
wants the sandbox puts `PAYPAL_API_BASE=https://api-m.sandbox.paypal.com`
(with sandbox credentials) in `.dev.vars`, which overrides the committed var;
`.dev.vars.example` carries the line. `apps/mcp/tests/deployment.test.ts`
fails if the committed var stops being the live base or the file names the
sandbox host again.

## What grants

`INVOICING.INVOICE.PAID` grants only when the invoice names a known tenant **and**
`isFullyPaid(invoice)` is true: `status` is `PAID`, a total
and a paid amount are present, and paid >= total, compared as integers. PayPal
fires `PAID` for partial and pending payments too, so the status alone is not
enough. The grant runs in one `claimAndGrant` batch with the event claim and the
invoice move, and writes one audit row:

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

**Refund before paid (#383).** A refund that arrives while its invoice is still
`pending` outran its PAID delivery. In the refund's own batch the route writes the
reversal fact `ignored:refund_before_paid:<invoice>` onto the refund event, guarded
on the invoice still being pending; the PAID batch checks for that fact and refuses
with `refused:invoice_reversed` instead of granting, so whichever batch commits
first, one invoice grants at most once and a reversed invoice never boosts. A PAID
for a stored invoice that is no longer `pending` is `ignored:invoice_<status>` (that
is, `ignored:invoice_paid`, `ignored:invoice_reversed` or `ignored:invoice_cancelled`);
a PAID for an invoice this service never sent still grants.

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

`POST /connect/donate` is the dashboard's donation entry point. Its body is two fields:

```json
{ "amount": "25.00", "idempotencyKey": "3f2b8c1e-9a4d-4e7b-8c21-5d6e7f809a1b" }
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

The answer to a new intent is the invoice, its amount, and the URL the donor pays at:

```json
{
  "invoiceId": "INV2-...",
  "amount": "25.00",
  "payUrl": "https://www.sandbox.paypal.com/invoice/p/#...",
  "status": "pending",
  "reused": false
}
```

`payUrl` is read back from the invoice (`detail.metadata.recipient_view_url`, or a `payer-view`
link): the create and send answers do not carry it. An invoice the customer cannot reach is a
failure, so no payer URL is `502`. The payer URL of a pending intent is cached per isolate for
60 seconds (at most 200 entries), keyed by invoice id and only ever served for a row already known to
be pending, so a retry does not read PayPal again (#387). Any PayPal failure is `502` with
`{"error": "paypal_unavailable"}`, and PayPal's `debug_id` is logged — never the token, never the
response body.

### The idempotency key: one intent, one invoice (#165)

`idempotencyKey` names an intent, and only the client knows which presses are one. The dashboard
mints a UUID with `crypto.randomUUID()` when the form is submitted and holds it until the press
resolves, so a double-click or a client retry resends the same key and a press after the page has
come back mints a new one. It is required, and it must be the 36-character lowercase shape
`crypto.randomUUID()` emits (`donationIdempotencyKeyAccepted` in `@zmcp/core`); anything else is
`422` with a message naming the field, and nothing is stored. The key is never logged, echoed or
returned.

**Why a time window was a guess.** Before the key, the route treated a pending invoice for the same
tenant and amount, created in the last 15 minutes (`DONATION_RESUME_WINDOW_MS`), as "the same
request". That infers an intent from "the same person asked for the same number recently", and it
is wrong both ways: a person giving twice on purpose was handed the first invoice, which after #164
could already be paid, and a retry that missed the window was mailed a second invoice. The window
stood in for a decision only the client can make, so it, `DONATION_INVOICE_SQL.pending` and
`pendingFor` are retired. Keeping them beside the key would have been two de-duplication rules
that disagree, and the weaker one would keep blocking people.

**What a key that already has a row answers.** `forIntent(tenantId, key)` returns the row for that
intent in any status, and the answer comes from the stored row, never from the request: `amount` is
the row's, so a retried intent carrying another amount is still the same invoice.

| Stored row                   | Answer                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `pending`, still live        | `{ invoiceId, amount, payUrl, status: "pending", reused: true }`, the URL read back from PayPal     |
| `pending`, past `expires_at` | `{ invoiceId, amount, status: "cancelled", reused: true }`, no `payUrl`: the route closes it (#243) |
| `paid`, `reversed`           | `{ invoiceId, amount, status, reused: true }`, no `payUrl`: the money already moved, nothing to pay |
| `cancelled`                  | `{ invoiceId, amount, status: "cancelled", reused: true }`, no `payUrl`: the invoice is closed      |
| a `reserve:` row, `pending`  | `429`, `Retry-After: 2`: an invoice still being created, not one to read back                       |
| a `reserve:` row, otherwise  | `409`: a creation that never finished and lapsed; the person starts again with a new key            |

The status is not the whole answer. A `pending` row is payable only while its `expires_at` is in the
future, so the route reads that column too, and when it has passed it closes the row with the sweep's
own statement (`status = 'pending' AND expires_at <= now`) before answering `cancelled` (#243). Leaving
that to the sweep is not enough: the sweep runs on its cron, and a retry arriving in the window before
the next run would otherwise receive a `payUrl` for an invoice PayPal has already lapsed — a link that
takes no money, which is the worst answer this route can give. `cancelled` is also what the dashboard
already renders as "that link expired before it was paid", and the next press mints a fresh key.

A retry of a paid intent is told it went through, which is the answer #164 made possible and could
not reach while the route guessed. A resume takes no place in the pending set and charges the
bucket nothing. A key the tenant has not used always creates, so a second deliberate donation of
the same amount, straight after the first, is never suppressed.

**The race.** Two simultaneous requests with one key both miss that first read, so the read is only
the fast path (it spares a rate charge on a press that already has its invoice). The reservation
is the authority: migration `0020`'s unique index on `(tenant_id, idempotency_key)` is the mutex,
and `DONATION_RESERVE` ends `ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT
NULL DO NOTHING RETURNING invoice_id`, so the loser gets an empty result and not an exception. An
empty result is ambiguous, because the same statement also returns nothing when the tenant holds
`DONATION_PENDING_LIMIT` places, so the route reads the key once:

1. a row is there: another request owns this intent, so answer by the table above;
2. no row, and the tenant holds `DONATION_PENDING_LIMIT` live pending places: the cap refused, the
   ordinary `429` with its `Retry-After`, and **not** a reused invoice;
3. no row and a free place: the winner released its reservation between our insert and our read.
   Insert once more (bounded, never a loop), and if that is empty too read once more and answer by
   whatever the read, or the cap, says. If nothing explains the refusal it is `503` with
   `Retry-After: 2`, because inventing an invoice is worse than saying so.

The loser's request has already paid one rate-bucket token by the time it loses; a resume found
before the reservation pays none.

A row whose id starts with `reserve:` is an invoice still being created, not one to read back.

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

Why it exists (#164): until this transition, `status` stayed `pending` forever, so a second
donation of the same amount inside the old 15-minute resume window was handed the invoice that was
already paid, and PayPal showed a page with $0.00 due. The window is gone (#165) and a key that
names a paid invoice is answered `paid`, with no payer URL. Migration `0011`'s comment still says the webhook does not write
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
| created → `pending`     | `POST /connect/donate`: reserved before the send, renamed after PayPal confirms it | duplicate id or `(tenant, key)` conflicts  |
| `pending` → `paid`      | `POST /paypal/webhook`, batched with the grant                                     | `status = 'pending'`                       |
| `paid` → `reversed`     | `POST /paypal/webhook`, `INVOICING.INVOICE.REFUNDED`                               | `status = 'paid'`                          |
| `pending` → `cancelled` | the 15-minute sweep (`scheduled`), only after PayPal cancelled                     | `status = 'pending' AND expires_at <= now` |

`paid`, `reversed` and `cancelled` are final. `cancelled` means one thing: **expired unpaid**. It
bought no days, and the statement says "Expired unpaid." with `days: 0`.

- **`expires_at`** is `created_at + DONATION_INVOICE_TTL_MS` (24 hours), written with the row. Rows
  that were `pending` when `0019` ran were backfilled with the same sum; every other row is `NULL`,
  because an expiry only means something for an unpaid invoice. `0019` is an `ALTER TABLE ... ADD
  COLUMN`, not `0018`'s rebuild: the column is nullable and no CHECK changes.
- **A lapsed link is the sweep's to close.** The key lookup is by intent, not by expiry, so a
  `pending` row past `expires_at` is still answered `pending` until the sweep marks it `cancelled`,
  at most a quarter hour; from then on its key answers `cancelled`. The old resume lookup refused
  an expired row at once, which is the one thing the key lookup does not do.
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

## Reading the history: `GET /connect/payments` (#168, #171)

The customer's own list of donations, for the statement page, with PayPal invoices and redeemed donation codes
merged into one list. Same session as every Connect route: the tenant is the one `AUTH.validateConnectSession`
names, and a `tenant` in the query is never read. A PayPal row selects invoice id, amount, currency, status,
`created_at` and `paid_at`; a code row selects from `donation_codes` on `redeemed_tenant_id` with
`redeemed_at IS NOT NULL`. Each row carries its rail:

```json
{
  "account": { "email": "reader@example.com" },
  "payments": [
    {
      "rail": "PayPal",
      "invoiceId": "INV2-...",
      "amount": "10.00",
      "currency": "USD",
      "status": "paid",
      "createdAt": 1766300000000,
      "paidAt": 1766300060000,
      "days": 30
    },
    {
      "rail": "code",
      "amount": "25.00",
      "currency": "USD",
      "status": "redeemed",
      "redeemedAt": 1766200000000,
      "days": 30
    }
  ],
  "nextCursor": null
}
```

`account.email` is read from `accounts.email` by the session's own account id, the same one-read
pattern `/connect/state` uses, and is `null` when the account carries no address. It is the top-level
answer's only field that names the person rather than their money, and the rows still carry no payer,
funding source, address, fee or total: `tests/connect.test.ts` holds both halves of that, a row with
none of it and an answer that may say whose statement it is.

A code row is a payment that arrived with no account on it and was spent while signed in (#154). It shows
the instant it was redeemed and the days it added, never the code, its hash or its id: the repository maps
only the amount, the currency (`DONATION_CURRENCY`) and `redeemed_at`, and the id exists only inside the
database's ordering. An unredeemed code has no `redeemed_tenant_id` and is absent from every statement; a
redeemed code whose tenant row was deleted has `redeemed_tenant_id` set NULL by the schema (`0022`), while
its `redeemed_at` remains the truth of the spend, so it belongs to no tenant's history either.

- **Order and paging.** Newest first by one stable sort key, the statement instant: an invoice's
  `created_at` or a code's `redeemed_at`. `limit` defaults to 25 and is capped at 100; `before` is an
  exclusive instant. `nextCursor` is the last row read's instant as a string when an older row exists,
  otherwise `null`. Rows sharing one instant are one indivisible group: when a page would end inside a
  group, the whole group is kept (so a page can exceed `limit` only for a tie), and the next page starts
  strictly older, which keeps the single-key cursor coherent across both tables. At one instant PayPal
  comes before code; within PayPal the invoice id descending is the tiebreak. A cursor on the instant
  alone cannot split two rows of one tenant at the boundary because no boundary ever splits a group; an
  invoice is a PayPal round trip, so a same-instant tie is rare and only the group rule matters.
- **`days`.** `BOOST_DURATION_DAYS` for `paid`, `reversed` and `redeemed` (each bought days; a reversal
  shortens nothing), `0` for `pending` and `cancelled`.
- **Who may read.** Any signed-in account, suspended or not: money is not a reason to hide the record.
  Signed out is `401`; an account with no tenant, or a tenant with no rows, is `200` with an empty list.
  A tenant that has never paid sees the empty state and the way to the Support Eisora button, never an
  explanation of a feature they have not used.
- **What it never carries.** No payer, funding source, address, fee, code identity or code hash, and no
  total. Summing money would have to name a currency, and a running figure reads as a balance when a
  donation buys time.
- **What disconnect leaves (issue #172).** Disconnecting deletes the Zotero key, the cached copies, the
  tenant's access tokens and its download links, and never `donation_invoices`, `donation_events` or
  `tenants.boost_until`. The statement keeps reading the same rows through the same session after the
  key is gone: a payment is not a cache to clean up, and a deleted receipt is a support ticket. The
  boost stays because it is the tenant's own purchase, not a credential. `tests/connect.test.ts`
  "disconnecting leaves the money record and the boost intact" owns both halves.
- **It is not a second copy of the library.** The statement is money and days only: no library title,
  item count or search history enters it. The route selects only the invoice and code columns
  (`invoice_id`, `amount`, `currency`, `status`, `created_at`, `paid_at`, `redeemed_at`) and never joins
  Zotero or reads the library. The same test asserts the row's keys are the closed money set and the
  answer carries no library-shaped word.
- **What a restore does.** `donation_invoices`, `donation_events`, `donation_codes` and
  `tenants.boost_until` are in the D1 dump and come back exactly as dumped; a restore never recomputes a
  boost from a payment row, so it never recreates a boost that was never granted. Rows written after
  the dump are gone. `packages/core/docs/13-backups.md` owns the full rule.

### Two tables, one statement: `DonationStatementRepository` (#171)

`packages/core/src/donations.ts` owns the merged query: `DonationStatementRepository.listForTenant` unions
`donation_invoices` (rail `PayPal`) and redeemed `donation_codes` rows (rail `code`) and maps each row to
the statement shape above. `DONATION_STATEMENT_SQL.page` selects both rails newest first by `instant` and
returns one row past `limit`; when that extra row shares the boundary instant, `atInstant` fetches the
whole group and `olderExists` decides whether a cursor is needed. The internal `tie` column (an invoice
id or the code's database id) is used only in `ORDER BY` and never leaves the mapping. `tests/connect.test.ts`
covers the route and its page boundary; `packages/core/tests/donations.test.ts` covers the repository,
including an unredeemed code, another tenant's code and a code whose tenant was deleted.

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

## Redeeming a code: `POST /connect/donate/redeem` (#154)

A payment that arrives through a channel with no field to name the buyer's account (a Ko-fi payment, a bank
transfer, a gift) cannot be granted when the money lands: nothing says which tenant it is for. The operator
turns the payment into a **code**, hands it to the buyer, and the buyer spends it from the dashboard while
signed in. The session names the account; the code names the amount; neither is read from the other's say-so.
The PayPal path is untouched, and this route sends no email.

**The code.** 128 random bits from `crypto.getRandomValues`, written in Crockford's base32
(`0123456789ABCDEFGHJKMNPQRSTVWXYZ`: no `I`, `L`, `O` or `U`) as 26 characters and shown in groups of four,
for example `3F3E-VSMG-QJK5-R8VG-PTFS-0AVT-G8`. What a person types is canonicalised first: trimmed,
uppercased, hyphens and spaces dropped, `I` and `L` read as `1`, `O` as `0`, and anything else outside the
alphabet, any other length, or a value of 2^128 or more is not a code. The format lives in
`packages/core/src/donation-codes.ts` and nowhere else; the operator script imports it.

**Storage.** Only the SHA-256 of the canonical 26 characters is stored (`donation_codes.code_hash`, migration
`0022`), so every way of typing one code reaches one row and a copy of the database spends nothing. 128 random
bits leave nothing to guess, so a fast hash is enough. The plaintext is never stored, logged, audited, or
echoed in an operator response.

**A code for a Ko-fi donation.** Migration `0025` adds nullable `donation_codes.kofi_transaction_id` with a
partial unique index and a foreign key to `kofi_donations` (`ON DELETE SET NULL`). Operator codes keep it NULL
and behave exactly as before. For a pending, unclaimed Ko-fi payment, `POST /kofi/code` derives the code
statelessly with HMAC-SHA-256 over `'kofi-code:v1:' || kofi_transaction_id` from `KOFI_CODE_KEY`, takes its
first 16 bytes in this same 128-bit Crockford format, and stores only its SHA-256 through
`DonationCodeRepository.issueKofi(codeHash, kofiTransactionId, Date.now())`. The insert is an `INSERT ... SELECT`
from the payment row (`ON CONFLICT DO NOTHING` on the unique link), so a repeat returns the same code and one
payment never gets two rows; the plaintext is returned to the internal authenticated caller only and never
reaches the database or a log. The Ko-fi webhook classifies a payment with
`donationAmountAccepted(amount, KOFI_DONATION_MIN_AMOUNT)`, so its floor is `1.00` while `POST /connect/donate`
and the operator script keep PayPal's `DONATION_MIN_AMOUNT` (`1.25`); the `500.00` ceiling is shared.

**Issuing.** `bun scripts/donation-code.ts issue --amount 25.00 [--remote]` validates the amount with
`donationAmountAccepted` under its default floor `DONATION_MIN_AMOUNT` (`1.25`, the same rule
`POST /connect/donate` uses; the Ko-fi webhook passes its own `KOFI_DONATION_MIN_AMOUNT`, `1.00`), inserts
the hash and the amount, reads the row back, and only then prints the code on stdout. It is local unless `--remote` is given and says which
database it touched. A database without migration `0022` refuses the insert and no code is printed.

**Spending.** The body is `{ "code": "..." }` and only `code` is read; the tenant comes from the session
(`ensureTenant`, as `POST /connect/donate` does, so a signed-in person with no tenant yet gets one). What the
code is worth is the `amount` on its row, never the request. Like `POST /connect/donate`, the route does not
refuse a suspended tenant: this is the person's own payment arriving.

The spend, the boost and the audit row are one `db.batch()` (`DonationCodeRepository.redeem`):

1. the boost, `UPDATE tenants SET boost_until = ?` (the same formula as the webhook's, `BOOST_EXTENSION` in
   `packages/core/src/tenants.ts`) `WHERE id = ? AND EXISTS` an unspent code with this hash **and**, when the
   code is linked to a Ko-fi payment, that payment is still `pending` and `claimed_at IS NULL`;
2. one `donation_received` audit row (`actor_kind` `account`, `actor_id` the account id, `field` `donation`,
   `event_id` NULL, `amount` the code's) `SELECT`ed from the same unspent, still-claimable code;
3. the spend, `UPDATE donation_codes SET redeemed_at = ?, redeemed_tenant_id = ? WHERE code_hash = ? AND
   redeemed_at IS NULL` (with the same pending+unclaimed guard for a linked code) `RETURNING amount`;
4. for a linked code only, the payment's claim: `UPDATE kofi_donations SET claimed_at = ?, claimed_tenant_id = ?
   WHERE kofi_transaction_id = (the code just spent by this tenant at `now`) AND outcome = 'pending' AND
   claimed_at IS NULL`. An operator code has no link and matches nothing.

**Why the guard is on the first two statements, and why they come first.** A D1 batch is one transaction, but
it does not stop when a statement matches no row: a batch of `[spend, boost, audit]` for a spent or unknown code
would still extend the boost and write an audit row. So the statements that grant carry the condition "this
code exists and is unspent, and any linked Ko-fi payment is pending and unclaimed", and the spend runs
**before** the claim but **after** those grants. A batch is a single transaction and D1 runs batches one at a
time, so all statements see the same state: a spendable code gets all its grants, and a spent, unknown or
already-claimed one gets none. The tempting alternative (spend first, then guard on `redeemed_at = now AND
redeemed_tenant_id = tenant`) is wrong: that condition is also true for a second request from the same tenant
in the same millisecond, which would extend the boost twice for one code. Nothing here depends on the clock
being unique. The route reads `Date.now()` once and uses it for the spend, the boost, the audit row and, for a
linked code, the payment's claim.

**One single-use mutex: the linked code.** The email-claim fallback was removed by issue #315, so spending the derived code is the only way a Ko-fi payment is claimed. The code batch marks the linked payment `claimed_at`/`claimed_tenant_id` only while it is `pending` and unclaimed and the code just spent for this tenant; an already-claimed payment fails every guard and answers the same `422` refusal with nothing written, and two concurrent redeems grant one. `docs/16-kofi.md` owns the Ko-fi side.

**The answers.** `200`:

```json
{ "amount": "25.00", "boostUntil": 1769900000000 }
```

`amount` is the code's own money string and `boostUntil` is epoch milliseconds, the same field and unit
`GET /connect/usage` reports, so the dashboard can show what the code added. There is no `days`: the boost is
`BOOST_DURATION_DAYS`, which is not this route's to repeat.

A code that is malformed, one nobody issued and one already spent are **one answer**, `422`, so the route is
not an oracle for which codes exist or have been used, and the code a person typed is never repeated:

```json
{ "error": "That code is not valid, has already been used or was typed wrong." }
```

Signed out is `401 { "error": "Sign in to continue." }`, a method other than `POST` is `405`, and a body that
is not JSON is `400`. Two concurrent requests for one code are exactly one `200` and one `422`, one boost
extension and one audit row; a code redeemed by one tenant never boosts another, and a `tenant` or `amount` in
the body is ignored.

## Idempotency

`donation_events.event_id` is PayPal's `event.id` as the primary key.
`DonationRepository.claim` is one `INSERT ... ON CONFLICT (event_id) DO UPDATE ... WHERE outcome IS
NULL AND received_at <= lease cutoff` (`DONATION_EVENT_LEASE_MS` = 60 seconds): a new id inserts, a
finished or in-flight delivery changes nothing, and an outcome-less claim whose Worker died is taken
over after the lease. A PAID that grants claims, moves the invoice `pending`→`paid`, extends the boost
and writes `granted` in one `db.batch()`, each statement guarded by the previous one's `changes() = 1`,
so a crash cannot leave a grant without its record and a second delivery cannot grant twice; a refund
writes its audit row and, when its invoice is still `pending`, the `ignored:refund_before_paid:<invoice>`
fact in the same batch, which a later PAID refuses. The same event delivered twice is one boost, one
audit row and two `200`s.

A donation **code** is idempotent the same way and for the same reason, by the schema: it is spent by one
`UPDATE ... WHERE redeemed_at IS NULL`, so the same code twice is one boost, one audit row, one `200` and one
`422`. It does not use `donation_events`: that table is PayPal's event ledger, and a code has no event id.

## Refusal shapes

The endpoint's JSON is only `{"received": true}` on `200` and `{"error":
"..."}` on `400`. Refusals of a verified event are not HTTP errors; their
reason is the `donation_events.outcome`:

| Outcome                                | Meaning                                                               |
| -------------------------------------- | --------------------------------------------------------------------- |
| `granted`                              | A fully paid invoice extended the boost                               |
| `refused:invoice_reversed`             | PAID for an invoice a refund already reversed                         |
| `refused:not_fully_paid`               | `PAID` event, but paid < total                                        |
| `refused:unknown_tenant`               | The reference names no tenant                                         |
| `ignored:missing_tenant_reference`     | No `eisora-tenant:` reference on the invoice                          |
| `ignored:invoice_paid`                 | PAID for an invoice already marked paid                               |
| `ignored:invoice_reversed`             | PAID for an invoice already reversed                                  |
| `ignored:invoice_cancelled`            | PAID for an expired, cancelled invoice                                |
| `ignored:refund_before_paid:<invoice>` | Refund arrived while the invoice was pending; stored for a later PAID |
| `ignored:refund`                       | Refund recorded; boost unchanged                                      |
| `ignored:unknown_tenant`               | Refund naming a tenant this database does not know                    |
| `ignored:unsupported_event`            | Any other event type                                                  |

`POST /connect/donate/redeem` is a signed-in route and answers in HTTP, not in an outcome column:

| Status | Body                                                                             | Meaning                                                    |
| ------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `200`  | `{"amount": "25.00", "boostUntil": <ms>}`                                        | The code was spent and the boost extended                  |
| `400`  | `{"error": "Send a JSON object with a \"code\" field."}`                         | The body was not JSON                                      |
| `401`  | `{"error": "Sign in to continue."}`                                              | No live session                                            |
| `422`  | `{"error": "That code is not valid, has already been used or was typed wrong."}` | Malformed, unknown or already spent: one answer, no oracle |

## Tests

`apps/mcp/tests/donations.test.ts` drives the real Worker with PayPal stubbed
at global `fetch`; the configured base in tests is `api-m.paypal.test`, so a
missed stub fails on DNS rather than reaching the real API. It covers the
grant, the replay, bad verification, a missing header, a partial payment, an
unknown tenant and a missing tenant reference, a refund, the audit row's contents, an
ignored event type, and that the postback carries the parsed event; plus the verification
budget and cache, the claim lease, and the refund-before-paid race (#383, #386).
`packages/core/tests/donations.test.ts` covers the repository, the invoice
arithmetic (including both `payments` shapes PayPal returns), and `donationInvoice`:
the tenant round trip through `invoiceTenantId`, the amount kept as an exact string,
the decimal validation, and that no payload value is a coerced number. The `.mjs`
command is exercised by hand against the sandbox, not by a stubbed `fetch`.
`apps/mcp/tests/donate-redeem.test.ts` drives `POST /connect/donate/redeem` through the real Worker and migrations
(the refusals, the boost arithmetic from null and stacked, the audit row, a double spend, concurrent spends, tenant
isolation, and the plaintext appearing nowhere), and `packages/core/tests/donation-codes.test.ts` covers the format,
canonicalisation, the hash and the repository.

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
