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
   any is `400` and nothing is read from the body beyond the raw text.
2. The raw body is read **once** and parsed **once**; that parsed object is the
   `webhook_event` sent to PayPal.
3. `POST {PAYPAL_API_BASE}/v1/oauth2/token` with
   `grant_type=client_credentials` and the client id/secret in the `Basic`
   header mints the access token.
4. `POST {PAYPAL_API_BASE}/v1/notifications/verify-webhook-signature` receives
   the five header values, `PAYPAL_WEBHOOK_ID`, and the event. Only
   `verification_status === 'SUCCESS'` continues.
5. `recordIfNew` inserts PayPal's `event.id` before any side effect. A replay
   is `200` immediately.
6. The event is handled, its outcome is written, and the answer is `200`.

A failed postback, a malformed body, or a body that is not a webhook event is
`400` and changes no state. Everything PayPal may legitimately deliver — a
partial payment, an unknown tenant, a refund, an event this endpoint does not
handle — is `200`, because a `4xx` costs three days of retries.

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
`ignored:missing_tenant_reference` with the money taken. A bare `custom_id` is still
accepted when a resource carries one, and nothing writes one today.

An unknown tenant, a reference naming no tenant, a partial or pending payment, and an
unhandled event type are recorded in `donation_events` as `refused:<reason>` or
`ignored:<reason>` and answer `200`.

`INVOICING.INVOICE.REFUNDED` writes `donation_refunded` and leaves
`tenants.boost_until` exactly as it was. A refund reverses money, not time the
tenant already spent under the boost; shortening it would also race the
expiry boundary the next admission reads.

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
`packages/core/tests/donations.test.ts` covers the repository and the invoice
arithmetic, including both `payments` shapes PayPal returns.
