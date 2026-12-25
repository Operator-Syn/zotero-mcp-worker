# Pacing: the per-tenant burst limit

`05-daily-caps.md` owns **how much** a tenant may spend in a day. This page owns
**how fast** — a separate limit, checked first, because the two answer different
questions and only one of them can be spent.

## Why a second limit exists

The daily cap alone lets a tenant spend its whole day's allowance in a minute.
When that happens the tenant is not "throttled": it is out. Its reads are gone
and its renders then fail on `daily_cap` for the remaining twenty-three hours,
which is the tenant starving itself.

The render concurrency gate is not that limit either. `RENDER_CONCURRENCY_LIMIT`
is acquired only for renders (`principal.ts`, `kind === 'render'`), so it bounds
how many PDF page renders run at once. Every other tool — search, item, list,
fulltext — bypasses it. Four concurrent renders finishing in 200 ms is twenty a
second; a loop of cheap reads never meets the gate at all. Concurrency bounds
simultaneous work, a rate bounds work per unit time, and a burst needs the
second one.

## Where the charge happens

`apps/mcp/src/principal.ts` — `continueWithTenant`, in this order:

1. the render slot, for a render only (a queue wait answers before pacing, so a
   retry against a busy renderer does not cost the tenant twenty tokens);
2. `consumeRate(env.DB, tenant.id, kinds, now)`, once for the request, at the
   sum of its calls' weights — this page;
3. `consumeUsage(env.DB, tenant.id, kinds, now, limits)`, once for the request,
   at the same total — the daily charge;
4. `tenantReach`, then dispatch.

The charge is per tool call, not per HTTP request (issue #215), and it is priced
in one statement (issue #226): a JSON-RPC batch dispatches every entry one after
another, so a batch of three renders costs 60 read-equivalents and one draw of 60
on the bucket, never one. A batch longer than `MAX_BATCH` (20, in `packages/mcp-core/src/mcp.ts`)
is refused with `400` and `-32600` before any entry runs, and the gate does not
charge it. The render slot stays one per request: a batch's entries run in
sequence, so it holds the renderer once at a time.

Because the whole batch is one weight in one statement, a refusal moves nothing:
a batch the daily cap cannot cover leaves both counter rows exactly where they
were, and a batch the bucket cannot cover leaves its tokens and instant exactly
where they were. The calls before the refused entry are not charged. A batch
heavier than the whole bucket — more than 360 read-equivalents unboosted, eighteen
renders — can never fit a single draw and is refused `rate_limit` outright; a
client that large has to split it. The pricing constants and the cap of four
renders per tenant are unchanged.

Pacing comes before the daily charge deliberately: a request refused here has
spent no budget. That is the whole point. `apps/mcp/tests/gate.test.ts` asserts
it directly — a paced request leaves `getUsage` at zero.

Both charges share `USAGE_WEIGHTS`: a render costs 20 read-equivalents, every
other admitted call costs 1. `consumeUsage` and `consumeRate` each accept one
kind or the batch's array of kinds and sum the weights themselves, so the gate
passes `kinds` once.

## The bucket

One row per tenant in `usage_rate`, holding a balance and the instant that
balance was last accounted for. `consumeRate` is one atomic statement:

- refill by `elapsed × 1` token, where elapsed is measured from the row's own
  `updated_at` and clamped at zero, so a clock that went backwards refills
  nothing;
- cap the balance at `RATE_BURST`;
- take the weight, but only if the balance covers it.

A refusal matches no row to update, so the balance and the instant stay exactly
where they were — the same "a refusal moves nothing" rule as the daily counter.
`updated_at` moves forward only (`MAX(updated_at, ?)`), because rewinding it
would hand the next request a free refill.

| Constant                 | Value | Meaning                                 |
| ------------------------ | ----- | --------------------------------------- |
| `RATE_BURST`             | 360   | read-equivalents spendable at once      |
| `RATE_REFILL_PER_SECOND` | 1     | 60 read-equivalents a minute, sustained |

An assistant making a handful of calls per turn never meets it. A loop that would
spend 10,000 in a minute is stopped at 360 and then paced at 60 a minute; an
empty bucket takes six minutes to refill. A
render's burst is eighteen and its sustained ceiling three a minute, which is the
intended consequence of charging a single-flight renderer its own weight.

Both numbers are arguments to `consumeRate`, and the `usage_rate` table is one
row per tenant regardless of them — so a tier or a route-specific limit is a
caller's decision later, not a migration.

## A call is charged by the Zotero requests it can make (issues #363, #372)

Every tool is priced by the upstream Zotero requests its worst case makes, decided from the arguments **before anything upstream**: the gate prices each `tools/call` with `toolReadUnits` (`@zmcp/mcp-core`, `src/batch.ts`) and charges that many read units on the bucket and on the daily cap together. A request that spends several Zotero calls cannot cost one, or batching would be a way round the limit, and a record that costs three cannot cost one, or the detail tools would be the cheap way to walk a library.

| Call                                                                       | Read units                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `zotero_collections`, `zotero_tags`, `zotero_get_note`, `zotero_libraries` | 1                                                            |
| `zotero_list_children`, per distinct key                                   | 1, at most 25 keys                                           |
| `zotero_get_annotations`, per distinct key                                 | 2 (the item and its children), at most 25                    |
| `zotero_get_item`, `zotero_fulltext`                                       | 3 (record, children, collections or full text)               |
| `zotero_citation`, per key given                                           | 1 each, at most 25                                           |
| `zotero_download_pdf`, `zotero_pdf_pages`                                  | 2 Zotero requests (the render weight is charged beside them) |
| `zotero_search` with a `tag`                                               | 3 (the search and up to two parent lookups)                  |
| `zotero_search` with `hasNotes: true`                                      | 9                                                            |
| with `hasAnnotations: true`                                                | 13                                                           |
| with both                                                                  | 18                                                           |
| with a tag as well                                                         | 4 pages × 3 calls + the scans, up to 26                      |
| `zotero_create_item`, `zotero_create_collection`                           | 2 (one write, one read-back)                                 |
| `zotero_update_item`, per item                                             | 1, plus 1 when no `version` was supplied, plus 1 read-back   |
| `zotero_trash_item`, `zotero_restore_item`, per key                        | 2, plus 1 read-back                                          |
| `zotero_delete_item`, per key                                              | 2, plus 1 read-back                                          |
| `zotero_update_collection`, `zotero_delete_collection`                     | 3 (version, write, read-back)                                |

The numbers are the upstream calls the call can make, worst case, from the same constants and validators the tool is bounded by, and `tests/pricing.test.ts` drives every tool at its worst case against a fake Zotero, counts the real requests and fails the moment a handler makes more than its price. The price is the ceiling and is never refunded: a cheaper answer when the library turns out small would be a price a caller could farm. The tool and the gate read the arguments through the same parser, so they cannot disagree. A malformed argument (an over-long list, a non-string entry, both key forms at once, a flag that is not `true` or `false`, a `confirm` that does not match) is refused by the tool before any request and is charged one, because a refusal does no upstream work. A repeated key is charged and fetched once. Library resolution costs nothing (a tenant's reach is local) and retries — the read client's 429 retry and the write client's one 412 retry — are not charged. The sum over a JSON-RPC batch is one draw on the bucket, so a request whose units add up to more than the bucket (360, or 720 boosted) can never fit; the refusal says to split it instead of to retry. The render weight is unchanged.

## What clients are told

The burst, the refill, the boost, the per-call charges and what a search or a write can cost are said to clients in one sentence, `hostedPacingNote()` in `src/pacing.ts`, built from the constants and `toolReadUnits` that enforce them. The MCP core has no copy of it: `dispatchTenantPost` hands it to `handleMcpPost` as `McpHost.pacingNote` for both tenant credentials, and the core appends it to `zotero_search`, `zotero_list_children` and `zotero_get_annotations` in `tools/list` and to the instructions in `server/discover` and `initialize`. The deployment credential is not metered, passes no host, and reads nothing about pacing; neither does any self-hosted server.

## The refusal

Status `429`, the same status as the cap because the client's move is identical —
wait `Retry-After`, retry — with a different `code` and a message that says which
limit it met:

```json
{
  "error": "Too many requests for read work: 1 read-equivalents are needed and about 0.0 are available. This is a burst limit that clears on its own, not the daily cap; retry after 1 seconds.",
  "code": "rate_limit",
  "retryAfterSeconds": 1
}
```

`Retry-After` is the real wait, computed from how short the balance is and the
refill rate, not an estimate: `ceil((weight − available) / refillPerSecond)`, at
least one second. For a render that is 20 seconds from an empty bucket.

The three refusals stay distinguishable by `code` and by when they lift:

| Refusal            | Status | `code`               | Lifts                    |
| ------------------ | ------ | -------------------- | ------------------------ |
| Daily cap          | `429`  | `daily_cap`          | at the next day boundary |
| Pacing             | `429`  | `rate_limit`         | in seconds               |
| Render concurrency | `503`  | `render_concurrency` | in seconds               |

## The tenant-only boundary

Like the daily cap, the deployment's `MCP_AUTH_TOKEN` names no tenant and is not
paced. Only `TENANCY_MODE=on` paths reach `consumeRate`.

## Tests

- `packages/core/tests/usage.test.ts` — the bucket itself: exact weight, an
  empty bucket refusing and moving nothing, the wait it reports being the wait
  that admits, the render weight, per-tenant separation, a backwards clock, and
  a burst ceiling.
- `apps/mcp/tests/gate.test.ts` — the `429`/`rate_limit` shape, zero upstream
  calls, no daily budget spent, the render weight, and the uncapped operator
  path.

## A boosted tenant

A tenant with a donation boost gets double the bucket: a burst of **720** that
refills at **2 per second**. `continueWithTenant` passes
`limits.rateBurst` and `limits.rateRefillPerSecond` from
`effectiveLimits(tenant.boostUntil, now)` into `consumeRate`; the numbers come
from `BOOST_MULTIPLIER`, not a second literal. A bucket row holds a balance, not
a capacity, so the next request after a boost starts or ends simply clamps to
the new burst. See `packages/core/docs/05-boost.md`.

## When this should move

D1 is a single SQLite primary and every request already writes the daily
counter, so this doubles the writes per request. At pilot scale that is
nothing. If write volume ever bites, the limiter moves into the Durable Object
that already exists for renders (`src/rendergate.ts`), which is exact and
already has storage, an alarm and tests — at the cost of a DO request on every
tool call, reads included. That trade is recorded in issue #7 and is not made
here.
