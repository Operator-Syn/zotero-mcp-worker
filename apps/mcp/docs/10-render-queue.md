# The render queue: waiting for one host, fairly

`06-render-concurrency.md` limits how many renders **one tenant** may have in
flight. This page is the second, later limit: the renderer is single-flight on
one host, so the renders every tenant was allowed to start still have to take
turns reaching it. Two limits, two questions:

| Question                          | Where                       | Refusal                                                  |
| --------------------------------- | --------------------------- | -------------------------------------------------------- |
| May this tenant start a render?   | `rendergate.ts`, per tenant | `503` `render_concurrency` (`Retry-After: 1`)            |
| Whose admitted render goes first? | `renderqueue.ts`, global    | `503` `render_queue_full` / `render_queue_timeout` (`5`) |
| Has this tenant spent its day?    | `principal.ts`, per tenant  | `429` `daily_cap` (until `resetAt`)                      |

The daily cap is unchanged and stays the outer budget refusal. A request that
is refused here is not work done, so it moves no daily counter.

## Why the queue is global

A queue per tenant cannot see the other tenants, so it cannot fix the thing
this limit exists for: four tenants each politely inside their own cap still
queue invisibly at the one host. `RENDER_QUEUE` is therefore **one** Durable
Object for the whole deployment, reached at the fixed name `render-queue`
(`idFromName('render-queue')`) — never at a tenant id. The per-tenant object
answers admission; this one answers ordering, and the two are never merged.

## Admission runs before ordering

`continueWithTenant` in `principal.ts` reserves the per-tenant slot first
(`reserveRender`), and only then asks the queue for the host slot. A tenant's
fifth render is therefore refused `render_concurrency` before it can occupy a
place in the global queue: admission never waits, and the queue never raises
the per-tenant cap.

The order of the two refusals is deliberate. A queue refusal returns the
per-tenant slot it already held, in `reserveRender`'s `finally`; otherwise a
busy host would slowly starve that tenant at four until the gate's alarm. The
dispatch boundary in `index.ts` releases the host slot first and the
per-tenant slot second, each with its own `.catch`, because they were taken in
the opposite order.

## Wait, don't spin

`acquireHostSlot(env, tenantId)` returns a promise the Durable Object holds
until a `releaseHostSlot` grants it or the budget expires. Nothing polls, and
no ticket is returned for the caller to re-ask about: a render already runs for
up to 90 seconds, so holding the request is the cheaper side of the wait.

`RENDER_QUEUE_WAIT_MS = 15_000` bounds the wait. A caller that reaches it is
refused `503` `render_queue_timeout` and its entry is removed from the queue, so
it cannot be granted later and cannot hold a place against another tenant. The
refusal says what happened and when to retry.

A live batch keeps its host lease by `renewHostSlot` before each `tools/call`
entry (through the same `renewLease` hook that refreshes the per-tenant slot). A
holder already past `RENDER_QUEUE_TTL_MS` is not revived: `renew` returns false,
and a throw is treated the same; either way the current and remaining batch
entries are refused closed with `503`, JSON-RPC `-32000`, `render_concurrency`
and `Retry-After: 1`, and nothing further is dispatched. A dead Worker's lease
still ages out on the same TTL.

## The limits

| Constant                          | Value     | Meaning                                                 |
| --------------------------------- | --------- | ------------------------------------------------------- |
| `RENDER_HOST_CONCURRENCY`         | `1`       | The host runs one render at a time                      |
| `RENDER_QUEUE_DEPTH`              | `8`       | At most eight requests may wait                         |
| `RENDER_QUEUE_WAIT_MS`            | `15_000`  | Longest a caller may wait before `render_queue_timeout` |
| `RENDER_QUEUE_TENANT_OUTSTANDING` | `2`       | At most two waiters per tenant; the fairness mechanism  |
| `RENDER_QUEUE_TTL_MS`             | `120_000` | A lease older than this is reclaimed by the alarm       |

Both refusals are `503` and carry `Retry-After: 5`; the `code` tells them apart.
`render_queue_full` has two causes, and the error text names which: the queue is
at its eight places, or this account already has its two.

## Fairness is FIFO plus a per-tenant outstanding limit

FIFO alone is not enough: one tenant can fill all eight places and a quiet
tenant then waits behind work it did not cause. So a request is only enqueued
when its tenant has fewer than two waiters; a third from that tenant is refused
immediately rather than accepted into a queue it cannot soon leave.

The release grants the **oldest** waiter. Because the per-tenant limit is
enforced at enqueue time and granting only lowers a tenant's outstanding count,
the oldest waiter is always eligible — no release has to skip a waiter, and an
edit that introduces skipping would break exactly this invariant.

## The alarm reclaims and serves

A Worker killed mid-render cannot run its `finally`, so the queue arms an alarm
at the earliest holder expiry or waiter deadline. It:

1. drops holders older than `RENDER_QUEUE_TTL_MS` (120s: the 90s render bound
   plus 30s for the record and file requests before it), so a dead isolate
   cannot hold the host forever;
2. expires waiters past `RENDER_QUEUE_WAIT_MS` with `render_queue_timeout`,
   removing them;
3. grants whatever the reclaim made room for, oldest first.

A waiter whose awaiting request is gone — the object was evicted and the
caller's RPC failed with it — is discarded rather than leased the host, because
there would be nobody to use or return that lease.

## The refusal body

Both shapes extend the Worker's existing `{error}` policy envelope:

```json
{
  "error": "Render queue is full: 8 renders are already waiting to start. Nothing was rendered; retry after 5 seconds, when a queue place frees.",
  "code": "render_queue_full"
}
```

```json
{
  "error": "Render queue wait timed out after 15 seconds: the render host was still busy, so nothing was rendered. Retry after 5 seconds.",
  "code": "render_queue_timeout"
}
```

`wrangler.jsonc` owns the binding (`RENDER_QUEUE`) and the migration tag
(`v2`, `new_sqlite_classes: ["RenderQueue"]`); `worker-configuration.d.ts` is
generated from it. A missing binding is a deployment fault, not a reason to
render unordered.

## Tests

`apps/mcp/tests/renderqueue.test.ts` drives the real Durable Object binding:
a second tenant waits and is granted on release (FIFO order), a tenant is held
to two waiters so a quiet tenant is served, the ninth waiter is refused
immediately at the depth cap, a waiter is refused and removed at the budget
(asserting the queue is empty, not just the error), exactly one lease exists
under three in-flight acquires, the alarm reclaims an abandoned lease and
serves the request behind it, and renewal keeps a live holder counted while a
lease past the TTL cannot be revived. Two more cases hold admission and ordering
apart through the real Worker: the fifth render is `render_concurrency` and never
reaches the queue, and a queue refusal returns the per-tenant slot. The live
batch's mid-request renewal and fail-closed refusal of the remaining entries live
in `apps/mcp/tests/two-tenant-render.test.ts`.
