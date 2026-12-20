# Daily caps: what a tenant may spend in a day

The approved ceiling (2026-12-20) is **10,000 read-equivalents per tenant per
day**, spent in any mix. Rendering is weighted far above a read because the
renderer is single-flight on one host: a render is the scarce resource, not a
Zotero API call.

## Weights and the cap

| Kind     | Constant              | Value  | Meaning                                                            |
| -------- | --------------------- | ------ | ------------------------------------------------------------------ |
| `read`   | `USAGE_READ_WEIGHT`   | 1      | One read-equivalent; every admitted tool call that is not a render |
| `render` | `USAGE_RENDER_WEIGHT` | 20     | One render costs 20 read-equivalents                               |
| both     | `USAGE_DAILY_CAP`     | 10,000 | Read-equivalents per tenant per day                                |

The two numbers are the same budget viewed from different ends: `10,000 / 20 =
500`, so a tenant may spend **10,000 reads, or 500 renders, or any mix that adds
up to 10,000** — 499 renders and 20 reads, say. A render costs 20 reads; there is
no separate magic number hidden in a call site, and the Worker asks for a kind
rather than a weight.

## One pool, two rows

The cap is a single budget. The table keeps **two rows per day** because
`/connect/usage` has to say which kind ate the day, not because the kinds are
limited separately:

- a read uses the plain `usageDay(now)` key (`YYYY-MM-DD`);
- a render uses the same day plus `:render`.

Both roll at the same boundary because the date prefix is still `usageDay()`.
This is why no migration was added: the existing key already admits the second
row, and the read row keeps exactly the key the schema has always written. The
rows are a breakdown; the **cap is their sum**, and the guard reads that sum (see
below). Until issue #114 the guard read one row at a time, so a tenant could
spend 10,000 read-equivalents of reads _and_ 10,000 of renders while the meter
reported the two against one limit.

## The charge is refused without moving either row

`consumeUsage(db, tenantId, kind, now)` is one statement, and its guard is the
pool — the sum of both rows for the day:

```sql
INSERT INTO usage_daily (tenant_id, day, weight)
SELECT ?1, ?2, ?3
WHERE (SELECT COALESCE(SUM(weight), 0) FROM usage_daily
       WHERE tenant_id = ?1 AND (day = ?4 OR day = ?4 || ':render')) + ?3 <= ?5
ON CONFLICT (tenant_id, day) DO UPDATE
SET weight = usage_daily.weight + excluded.weight
WHERE (SELECT COALESCE(SUM(weight), 0) FROM usage_daily
       WHERE tenant_id = ?1 AND (day = ?4 OR day = ?4 || ':render')) + excluded.weight <= ?5
RETURNING (SELECT COALESCE(SUM(weight), 0) FROM usage_daily
           WHERE tenant_id = ?1 AND (day = ?4 OR day = ?4 || ':render')) AS used
```

`?1` is the tenant, `?2` the counter key, `?3` the weight, `?4` the plain usage
day and `?5` the cap. The plain day is bound **separately** because a render's
own key already ends `:render`; guarding on the key would look for
`<day>:render:render` and see nothing. The insert branch is guarded as well as
the conflict branch: without that, a day whose renders had filled the pool could
still be joined by its first read, because the update guard never runs for a row
that does not exist yet. The sum is evaluated inside the statement, so the
decision and the increment cannot be separated and two concurrent requests —
even of different kinds — cannot both take the last room. Values go only through
`bind()`; like every other statement in the module, the SQL string lives in `SQL`
so the injection test can read it.

**A refusal is not always exactly at the cap.** The guard refuses when
`pool + weight > cap`, so at the moment of a refusal `used` lies in
`(cap - weight, cap]`:

- a read (weight 1) is refused exactly at the cap;
- a render (weight 20) is refused anywhere from `cap - 19` to `cap` — at the base
  cap, 9,981 to 10,000 read-equivalents, or 99.81% to 100%.

The displayed share rounds to 100%, and `remaining` is always less than one
charge of the refused weight. But `used === limit` is **not** the invariant: a
threshold alert written that way would never fire on a render refusal. Code
against `remaining < weight` — or `used + weight > limit` — and take `used` as
"the pool, which never exceeds the cap".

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
refusal with the reset and unchanged rows, the pool refusing across kinds, two
concurrent charges of different kinds, a refused render leaving the meter short
of the cap rather than at it, the non-UTC reset instant, and the day roll with
the old row still readable. The Worker's refusal shape and the uncapped operator
path are in `apps/mcp/tests/gate.test.ts`.
