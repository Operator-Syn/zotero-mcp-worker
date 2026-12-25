# Donation boost: double limits for thirty days

A donation doubles a tenant's daily weighted cap and its pacing bucket for
**thirty days from the donation**. Nothing is sold: there is no price, no term
and no lapse. The thanks for an act of support is higher limits, and when they
end the tenant simply goes back to the base numbers and keeps reading.

## The migration

`migrations/0003_tenant_boost.sql` is one statement:

```sql
ALTER TABLE tenants ADD COLUMN boost_until INTEGER;
```

`boost_until` is epoch milliseconds, the same unit as `usage_rate.updated_at`.
`NULL` means never boosted; there is no separate flag column. 0003 was reserved
for this and applies after 0004-0007 had shipped; it depends only on 0001. Like
the rest it is not idempotent: SQLite refuses a duplicate column, so a second
application fails loudly. **Applying it to production is a separate, manual
step, and it must happen before the code that reads the column is merged**,
because the merge deploys the Worker and `getTenant` selects `boost_until`.

## Rolling thirty days, not the calendar month

A donation on the 31st would buy exactly one day under the calendar-month
reading, which is the worst deal for the person who just gave, and the
difference is invisible until it happens to someone. Rolling thirty days is no
more code (`boost_until` is one integer compared against a clock) and a repeat
donation can accumulate, which the calendar month cannot express without a
second column.

## One multiplier

`BOOST_MULTIPLIER` (2) is the only place the doubling is written. `effectiveLimits`
multiplies `BASE_LIMITS` by it, so the boosted numbers are derived:

| Limit                     | Base                       | Boosted |
| ------------------------- | -------------------------- | ------- |
| Daily cap                 | `USAGE_DAILY_CAP` 10,000   | 20,000  |
| Pacing burst              | `RATE_BURST` 360           | 720     |
| Pacing refill, per second | `RATE_REFILL_PER_SECOND` 1 | 2       |

Never write 20,000 or 720 in code or a test: a second literal is a second
promise waiting to disagree with the first. `BOOST_DURATION_DAYS` (30) is
likewise the one source of the duration; the milliseconds are derived from it.

## The strict boundary

`effectiveLimits(boostUntil, now)` is pure and takes the clock as an argument.
A tenant is boosted only while `now < boostUntil`: **at exactly `boost_until`
the boost is over.** `tests/usage.test.ts` pins that instant with a literal.

## Expiry suspends nothing

There is no grace ladder and no `suspended` transition. After the boundary the
limits revert to `BASE_LIMITS` and the tenant keeps its access. A refusal keeps
its existing shape; only the number in it changes. The operator's shared token
names no tenant and stays uncapped and unboosted.

## Recording a donation

`TenantsRepository.recordBoost(tenantId, now)` is one atomic statement:

```sql
UPDATE tenants SET boost_until = MAX(COALESCE(boost_until, ?2), ?2) + ?3
WHERE id = ?1 RETURNING boost_until
```

The new boundary is the later of the existing boundary and `now`, plus thirty
days. A live boost is extended from its end, so repeat donations **accumulate**
and nobody loses what they already had; an absent or expired boost starts from
now. It returns the new instant, and throws for an unknown tenant rather than
recording nothing.

The caller is now `apps/mcp/src/donations.ts`: a verified
`INVOICING.INVOICE.PAID` for a fully paid invoice resolves the tenant from
`detail.reference`, or its private twin `detail.memo`, behind `eisora-tenant:`,
and calls `recordBoost`. A bare `custom_id` names nobody (#208): this service
never writes one, so a value there was written outside the Worker. "Fully paid"
means a positive total covered by money paid in `DONATION_CURRENCY` (#210), so a
zero-total invoice and a payment in another currency are refused. The webhook's
idempotency record (`donation_events`, migration `0008`) is inserted before this
call, so a retry cannot extend the boost twice. A refund writes an audit row and
deliberately does **not** shorten `boost_until`.

## Tests

`packages/core/tests/usage.test.ts` "donation boost" covers the limits, the
boundary, the doubled cap and bucket, and the three `recordBoost` cases;
`apps/mcp/tests/gate.test.ts` "the donation boost at the gate" covers the `429
daily_cap` at the doubled cap and the unboosted tenant at the base. The webhook
and its record are `apps/mcp/tests/donations.test.ts` and
`packages/core/tests/donations.test.ts`.
