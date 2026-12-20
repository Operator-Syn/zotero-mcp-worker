# Daily caps: what a tenant may spend in a day

The approved ceiling (2026-12-20) is **10,000 reads and 500 renders per tenant
per day**. Rendering is weighted far above a read because the renderer is
single-flight on one host: a render is the scarce resource, not a Zotero API
call.

## Weights and the cap

| Kind     | Constant              | Value  | Meaning                                                            |
| -------- | --------------------- | ------ | ------------------------------------------------------------------ |
| `read`   | `USAGE_READ_WEIGHT`   | 1      | One read-equivalent; every admitted tool call that is not a render |
| `render` | `USAGE_RENDER_WEIGHT` | 20     | One render costs 20 read-equivalents                               |
| both     | `USAGE_DAILY_CAP`     | 10,000 | Read-equivalents per tenant per day                                |

The two numbers are the same budget viewed from different ends: `10,000 / 20 =
500`, so a tenant reaches either **10,000 reads** or **500 renders** in a day.
A render costs 20 reads; there is no separate magic number hidden in a call
site, and the Worker asks for a kind rather than a weight.

## Two independent counters in one table

`usage_daily` was created with primary key `(tenant_id, day)` and one `weight`
column. Read and render budgets must refuse independently — exhausting reads
must not block a render, and vice versa — so the kind is part of the counter
key, not a second table:

- a read uses the plain `usageDay(now)` key (`YYYY-MM-DD`);
- a render uses the same day plus `:render`.

Both roll at the same boundary because the date prefix is still `usageDay()`.
This is why no migration was added: the existing key already admits the second
row, and the read row keeps exactly the key the schema has always written.

## The charge is refused without moving the counter

`consumeUsage(db, tenantId, kind, now)` is one statement:

```sql
INSERT INTO usage_daily (tenant_id, day, weight)
VALUES (?, ?, ?)
ON CONFLICT (tenant_id, day) DO UPDATE
SET weight = usage_daily.weight + excluded.weight
WHERE usage_daily.weight + excluded.weight <= ?
RETURNING weight
```

The `WHERE` is the cap. When the weighted total would exceed it, no row is
updated and `RETURNING` yields nothing, so the caller gets `allowed: false`
with the counter exactly where it was. Because the decision and the increment
are the same statement, two concurrent requests cannot both take the last unit.
Values go only through `bind()`; like every other statement in the module, the
SQL string lives in `SQL` so the injection test can read it.

## The reset instant

A refusal carries `resetAt` (ISO) and `retryAfterSeconds`, both from
`usageReset(now)`. `usageReset` derives the next boundary from `usageDay()` and
the single `USAGE_DAY_OFFSET_MINUTES` constant: the shift is applied to find the
local day, that day is advanced by one, and the shift is removed again. It is
never `now + 24h`, which drifts off the boundary. A test asserts the exact
instant for a `480`-minute (UTC+8) boundary, e.g.:

- `now = 2026-12-19T20:00:00.000Z`, offset `480` → reset `2026-12-20T16:00:00.000Z`;
- `now = 2026-12-20T16:00:00.000Z` (exactly on the boundary) → `2026-12-21T16:00:00.000Z`.

The production constant is `0` (00:00 UTC); moving it moves the reset with no
other edit. The offset argument on `usageDay`/`usageReset` exists only so the
test can prove a non-UTC boundary without changing the constant.

## Where it is consumed, and where it is not

The cap is consumed **once**, in `apps/mcp/src/principal.ts`, where a tenant
request is admitted and **before** `tenantReach` or any tool runs. A refused
call therefore reaches neither Zotero nor the renderer, and a tool handler never
charges a second time. `apps/mcp/docs/05-daily-caps.md` owns the `429` shape.

A request with **no tenant** — the deployment's `MCP_AUTH_TOKEN` path — is not
capped. That is a decision, not an oversight: the token is the operator's own
key, and one mis-set counter must not take the whole deployment down. The
counter is keyed by tenant id, and that path has none.

## Tests

`packages/core/tests/usage.test.ts` owns the counter: under-cap increments,
refusal at the cap with the reset and an unchanged row, independent read/render
budgets, the non-UTC reset instant, and the day roll with the old row still
readable. The Worker's refusal shape and the uncapped operator path are in
`apps/mcp/tests/gate.test.ts`.
