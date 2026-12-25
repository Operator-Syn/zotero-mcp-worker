# Render concurrency: the `503` that lifts in seconds

The daily cap (`05-daily-caps.md`) limits how much a tenant may do in a day;
this page limits how many renders **that tenant** may have in flight at once.
They are separate limits with separate remedies:

| Refusal            | Status | `code`               | Remedy                                     |
| ------------------ | ------ | -------------------- | ------------------------------------------ |
| Daily cap          | `429`  | `daily_cap`          | Wait for `resetAt` (the next day boundary) |
| Render concurrency | `503`  | `render_concurrency` | Wait `Retry-After: 1` second               |

A client that backs off on `429`/`daily_cap` should not wait until tomorrow for
a queue slot, which is why the concurrency refusal is not another `429`.

This page owns **admission**: whether a tenant may start a render. The single
render host's **ordering** — who among the admitted renders goes first — is a
separate, global limit in `10-render-queue.md`, with its own two codes.

## The count lives in a Durable Object, one per tenant

The Worker is stateless and runs in many isolates, so a module-scope counter
would be wrong: two isolates could both read three and both admit a fourth.
`apps/mcp/src/rendergate.ts` defines `RenderGate`, a Durable Object reached
through the `RENDER_GATE` binding at `idFromName(tenantId)` — the tenant id,
never a library id. Its storage holds the acquired-at instants of live slots,
and `blockConcurrencyWhile` makes each read-modify-write one critical section.

`wrangler.jsonc` owns the binding and the migration tag
(`new_sqlite_classes: ["RenderGate"]`); `worker-configuration.d.ts` is generated
from it. A missing binding is a deployment fault, not a reason to render
uncapped.

## Where a slot is taken and returned

`apps/mcp/src/principal.ts` — `continueWithTenant` — reserves the slot **before**
it consumes the daily counter and before it loads the reachable set. That order
is the guarantee:

- a refusal reaches neither Zotero nor the renderer;
- a refused render is not work done, so the daily counter does not move;
- a tenant already at its daily cap but under the concurrency limit still
  receives the daily cap's `429`, because the slot is returned when the cap
  refuses.

The dispatch boundary in `apps/mcp/src/index.ts` releases the slot in a
`finally` after `handleMcpPost` answers, on success and on a thrown tool alike.
Every refusal between the acquire and that hand-off returns the slot inside the
gate itself. A release for a slot that is not held is a no-op.

## A live batch renews before each entry

A request may carry a batch of sequential `tools/call` entries, each able to run up
to the renderer's 90-second bound. `continueWithTenant` attaches a `renew` function
to the granted outcome when it holds both leases, `dispatchTenantPost` passes it as
the host's `McpHost.renewLease` hook (not a fifth positional argument), and
`handleMcpPost` calls it before every `tools/call` entry. `renewRender` refreshes
the per-tenant slot's acquired-at and `renewHostSlot` refreshes the global host
lease. A lease already past its TTL is not revived: `renewRender`/`renewHostSlot`
return false, and a thrown failure is treated the same. Either way the current and
remaining entries are refused without dispatch: JSON-RPC error `-32000` with
`code: 'render_concurrency'`, HTTP `503` and `Retry-After: 1`; the entries before
the failure are kept.

## The alarm is the backstop

A Worker killed mid-render cannot run its `finally`. The gate therefore arms an
alarm at the earliest slot's expiry and reclaims every slot that has outlived
`RENDER_SLOT_TTL_MS = 120_000`: `render.ts` bounds one renderer call at 90
seconds, and the record and file requests preceding it get 30 seconds. The
alarm serialises with acquire and release, so a reclamation cannot race a
release into a negative count. A tenant is never held at four forever by a dead
isolate; it waits at most `120s` from admission, and normally much less.

## The operator credential is uncapped here too

A request authenticated by the deployment's `MCP_AUTH_TOKEN` names **no
tenant**, never enters `continueWithTenant`, and therefore reserves no slot. It
is the deployment's own key: a counter or a queue mis-set for a customer must
not be able to shut the deployment down. Only the tenant paths
(`TENANCY_MODE=on`, a tenant token or an OAuth subject) acquire a slot.

## The refusal body

It extends the Worker's existing policy shape rather than inventing a second
envelope:

```json
{
  "error": "Render concurrency limit reached: 4 renders are already in flight for this account. This limit lifts as they finish, so retry after 1 second; it does not wait for the daily reset.",
  "code": "render_concurrency"
}
```

`Retry-After` is the literal `1`, fixed by the approved limit rather than
computed from the clock. The daily cap's `code` is `daily_cap`, so both
directions are machine-distinguishable.

## Tests

- `apps/mcp/tests/rendergate.test.ts` — the Durable Object against the real
  binding: four then refuse, release, two tenants independently, the alarm
  reclaiming an abandoned slot, and renewal keeping a live slot counted while a
  lease past the TTL cannot be revived. The ceiling is pinned as a literal `4`, so
  raising it fails the test rather than moving its expectation.
- `apps/mcp/tests/render.test.ts` — the request boundary: `503` shape, no
  renderer call and no counter movement on a refusal, slot release after
  success and after a tool error, alarm recovery through the Worker, and the
  `429`/`daily_cap` versus `503`/`render_concurrency` distinction in both
  directions.
- `apps/mcp/tests/two-tenant-render.test.ts` — the live batch: renewal before
  each entry, and fail-closed refusal of the current and remaining entries when
  renewal returns false or throws, without dispatching them.
