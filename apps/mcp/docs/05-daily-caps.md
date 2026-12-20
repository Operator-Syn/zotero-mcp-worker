# Daily caps: the `429` a tenant receives

`packages/core/docs/03-daily-caps.md` owns the counter, the weights and the
reset instant. This page owns what a client sees and where the charge happens in
the Worker.

## Where the charge happens

`apps/mcp/src/principal.ts` — `continueWithTenant`, after the identity, key and
tenant write-policy checks have passed and **before** `tenantReach` and before
`handleMcpPost` dispatches anything. Concretely, for one POST:

1. an OAuth or tenant token resolves to one tenant;
2. its credential decrypts and the tenant's own write policy allows the call;
3. the request's tool calls are known and at least one names a real tool;
4. `consumeRate(env.DB, tenant.id, kind, now)` paces it — refusing a burst
   before it can spend anything (`09-rate-limit.md`);
5. `consumeUsage(env.DB, tenant.id, kind, now)` charges it;
6. only then does the reachable set load and the tool run.

A request containing `zotero_pdf_pages` is charged the **render** weight (20
read-equivalents); every other admitted tool call is charged one **read**. A
request that names no tool (`initialize`, `tools/list`, `ping`) costs nothing.
Batches are charged once per request, by kind; a batch that includes a render is
a render charge. A tool handler never calls the counter, so the weight cannot be
taken twice.

This ordering is what makes a refusal free: a capped call performs no Zotero
request and never reaches the renderer. `apps/mcp/tests/gate.test.ts` sends a
capped read and a capped render with a `fetch` stub that throws on any call, and
asserts zero upstream calls.

## The cap is per counter, not per allowance

`consumeUsage` compares one row against `limits.dailyCap`: reads land under `<day>` and renders under
`<day>:render`, and each is capped on its own. A tenant can therefore spend its whole read budget and
still render, or the reverse, and a refusal is always about one counter.

`docs/11-usage-display.md` records what that does to the share the dashboard and `/connect/usage`
report, and **#114** decides whether the two become one pooled allowance. Until it is decided, do not
describe the allowance as a single budget in any document or sentence a customer reads.

## A page served from the cache

`zotero_pdf_pages` stores every page it renders in R2 and serves repeats from
there (`08-object-retention.md`), but a hit is charged exactly like a miss: the
render weight, one of the tenant's four render slots, one place in the render
queue. The weight is decided from the request's shape before anything upstream
is touched, which is the only point where a `429` can be answered for free.

That is the price, not an oversight. What a tenant buys is the request, not this
server's CPU, so a warmer cache is not their discount; and a price that drops on
a hit is a price a caller can farm by asking only for the pages that are already
warm. Hence no refund, no reduced weight for a hit, and no top-up inside the
handler. The consequence a client can meet: a request served entirely from R2
still takes a queue place and can be refused `render_queue_timeout`
(`10-render-queue.md`), because a page request is admitted as a render-class
request either way.

## The refusal

Status `429`. The body extends the Worker's existing policy shape rather than
inventing a second one:

```json
{
  "error": "Daily usage cap reached for read work; it resets at 2026-12-21T00:00:00.000Z.",
  "code": "daily_cap",
  "resetAt": "2026-12-21T00:00:00.000Z"
}
```

`resetAt` is the machine-readable instant, `error` is the sentence a client can
display, and the `Retry-After` header carries the same instant in whole seconds
(`86400` for a full day). Both come from `consumeUsage`; the Worker does not
compute a second reset time. `code` is `daily_cap`, distinct from the render
concurrency refusal's `render_concurrency`: the cap lifts at the next boundary,
the queue lifts in seconds (`06-render-concurrency.md`).

## The tenant-only boundary

A request authenticated by the deployment's `MCP_AUTH_TOKEN` has **no tenant**
and is not capped. That is deliberate: the token is the operator's own key, and
a counter mis-set for a customer must not be able to shut the deployment down.
`apps/mcp/tests/gate.test.ts` puts a tenant at its ceiling and then drives a
tool call with the operator token; it succeeds. Only the tenant paths
(`TENANCY_MODE=on`, a tenant token or an OAuth subject) are charged.

## A boosted tenant

A tenant with a donation boost (`tenants.boost_until` in the future) gets double
the cap: **20,000** read-equivalents a day. `continueWithTenant` computes
`effectiveLimits(tenant.boostUntil, now)` once and passes it to `consumeUsage`;
the number comes from `BOOST_MULTIPLIER`, not a second literal, and the refusal
keeps its `429 daily_cap` shape with the doubled `limit`. At exactly
`boost_until` the boost is over. See `packages/core/docs/05-boost.md`.

## Tests

- `packages/core/tests/usage.test.ts` — the counter and reset (in `@zmcp/core`).
- `apps/mcp/tests/gate.test.ts` — the `429` shape, the render kind, no upstream
  call on refusal, and the uncapped operator path.

## Not this page

Pacing — how fast a tenant may spend, as distinct from how much — is
`09-rate-limit.md`. It is checked at the same point in `continueWithTenant`, one
step earlier, and it is the reason a burst cannot burn the day's allowance.
