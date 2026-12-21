# Usage display: `GET /connect/usage`

The dashboard shows a signed-in person their daily allowance, what they have spent today and when it resets. This page is the route that feeds it.

## The endpoint

`GET https://zotero-mcp.syn-forge.com/connect/usage`, a fifth Connect route beside `/connect/key`, `/connect/state`, `/connect/disconnect` and `/connect/signout`. It is authenticated exactly like `/connect/state`: the `connect_session` cookie is read, `AUTH.validateConnectSession` is asked which account it names, and `null` is `401` with `{"error": "Sign in to continue."}`. The CORS policy, the foreign-`Origin` `403` and the preflight (`GET, OPTIONS`) are `handleConnect`'s and are not repeated here.

```json
{
  "limit": 10000,
  "used": 3140,
  "readCalls": 3000,
  "pages": 7,
  "remaining": 6860,
  "pagesRemaining": 343,
  "resetAt": "2026-12-21T00:00:00.000Z",
  "boostUntil": null
}
```

| Field            | Meaning                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `limit`          | `effectiveLimits(tenant.boostUntil, now).dailyCap`: 10,000 for everyone, doubled while a donation boost is live. Never a literal here |
| `used`           | `readCalls + renderUnits`: the whole pool, the one budget `consumeUsage` refuses against                                              |
| `readCalls`      | The read counter for the current usage day. A read costs 1, so this is also the number of calls                                       |
| `pages`          | `Math.floor(renderUnits / USAGE_RENDER_WEIGHT)`: scanned pages rendered today, from the `<day>:render` counter                        |
| `remaining`      | `Math.max(0, limit - used)`; never negative                                                                                           |
| `pagesRemaining` | `Math.floor(remaining / USAGE_RENDER_WEIGHT)`: whole scanned pages the remainder still buys; `0` under one page's worth               |
| `resetAt`        | `usageReset(now).toISOString()`: the next day boundary, the same instant a refused call reports                                       |
| `boostUntil`     | The tenant's own `boost_until` in epoch milliseconds, or `null` when it has never been boosted                                        |

The clock is read once per request, so the eight fields describe one instant. The tenant is found by the same lookup `/connect/state` uses (`tenantForAccount`). An account that has signed in but never stored a key has no tenant, and the route answers `404` with a sentence saying so rather than inventing a zero; the dashboard only asks once a key is stored.

## `/connect/state` is the only route that names a suspension

A valid session may read **its own** tenant's state, and only `GET /connect/state` answers `{"connected": true, "suspended": true, "suspendedAt": …, "reason": …, "permissions": null, "libraries": []}` for a suspended tenant (issue #111). It returns before any Zotero call or key decryption, so it is not a way to test a stored key. `/mcp`, `/connect/key`, `/connect/usage` and every other route answer exactly as before, and `/mcp` stays the same opaque `401`: the gate's opacity is what stops a credential being used to probe whether a tenant exists, and telling a person their own state reveals nothing about anyone else. A session that names no account is still `401`.

## Units, and why the two rows are reported apart

Any admitted call costs 1; a page render costs `USAGE_RENDER_WEIGHT` (20), because the renderer is the scarce resource. The charge and the meter both work over one pool: reads are stored under the plain day key and renders under `<day>:render` (`usageCounterKey`), and `usageToday` returns the two apart (`{ readCalls, renderUnits }`) from one statement, with conditional sums over `day = ?2` and `day = ?2 || ':render'` rather than a `LIKE`. The Worker turns them into `used`, `pages` and the two remainders using `USAGE_RENDER_WEIGHT` from `@zmcp/core`, never a literal 20.

They are reported apart because one total hides which kind is eating the day: a scanned page is 20 requests, so 400 units could be 400 questions or 20 pages, and the person can only act on the difference. The dashboard therefore says a share (`used / limit`), the two counters (`readCalls` requests, `pages` scanned pages) and `pagesRemaining`, which is the number that tells them whether another scan fits. It carries no footnote about units; the one sentence it keeps (one request is one question, a scanned page counts as 20) is checked against the core constant by `apps/dashboard/tests/jsdom/usage.test.tsx`, which reads `USAGE_RENDER_WEIGHT` from the core source.

## The cap is one pool over two rows, and the share reports it

`limit` is a single number and `used` is the sum of two counters, and the charge caps **that sum**:
`consumeUsage` compares `(SELECT SUM(weight) FROM usage_daily WHERE tenant_id = ? AND (day = ?d OR day = ?d || ':render')) + excluded.weight`
against `limits.dailyCap`. One budget of 10,000 read-equivalents, spendable in any mix of reads and
renders; the `<day>` and `<day>:render` rows exist only so this route can report the breakdown, and
`used` is their sum at every instant.

What a customer sees follows from that, and it is the property #114 asked for:

- **A refusal lands within one charge of the cap, and the share rounds to 100%.** The guard turns a
  charge away when the pool cannot take its weight (`used + weight > limit`), so at a refusal `used`
  sits in `(limit - weight, limit]`: exactly the cap after a read, and up to 19 read-equivalents short
  of it after a render at the base cap (9,981 to 10,000, or 99.81% to 100%). The share therefore rounds
  to 100% and `remaining` is always smaller than the charge that was refused. **The invariant is
  `remaining < weight`, not `used === limit`** — a threshold alert written as equality never fires on
  a render refusal (#113, #115, #116). What cannot happen either way is a share past 100% with
  nothing refused, or a tenant refused on one kind being told there is room on the other.
- **The two counters are a breakdown, not two budgets.** `readCalls` and `pages` still say which kind
  is eating the day — a page costs `USAGE_RENDER_WEIGHT` read-equivalents — and `pagesRemaining` still
  answers whether another scan fits.

A percentage of the allowance from `used / limit` is therefore sound, including for the warning
thresholds (#113, #115, #116): an alert at 90% now means 90% of one pool with 10% left to spend.

## What a client sees

The meter is not the only place the allowance shows. When a successful tool call carries the pool
past 50%, 75%, 90% or empty for the first time that day, the result's first text block ends with one
extra paragraph, for example `You have used 75% of today's allowance (7,500 of 10,000). It resets
at 2026-12-20T00:00:00.000Z.` or, on the call that empties the pool, `That used the last of today's
allowance. Calls are refused until 2026-12-20T00:00:00.000Z.` Each threshold speaks once per day,
and a call that jumps several at once speaks only the most urgent. The mechanism and its reasoning
are in `packages/core/docs/06-notices.md`.

The result can also carry a sentence about a donation instead of the allowance: with a live boost,
the call that reaches its last week, then its last three days, then its last day appends
`Your donor boost ends on 2026-12-26. Limits return to the base rate after that.` once per window per
boost (issue #109). The boost is asked first, so the two can never both speak on one call: the
allowance threshold that did not get the sentence records nothing and speaks on the next call. The
date is UTC, because the server has no visitor zone; the dashboard's own line (`docs/11-usage-display.md`
below, and `apps/dashboard/AGENTS.md`) carries the local date and the day count.

The sentence is added to the result that succeeded and to nothing else. A refusal (`429`), a gate
`403` (no key, wrong scope), a gate `502`, a result with `isError: true`, `initialize`,
`tools/list`, `ping` and the operator's shared token carry none, and `resultType` and every other
block are untouched.
(`structuredContent` is named nowhere here on purpose: no path in this Worker produces it.) The notice is written after the tool has run, so a call that failed does not
use up the announcement and the next success still carries it. If the write fails it is logged and
the result goes out exactly as it would have without one.

## It charges nothing

Reading your own meter is not a tool call. The handler never calls `consumeUsage` or `consumeRate`, and `usageToday` is a `SELECT` that inserts and increments nothing. A tab left open polling every five seconds therefore cannot spend the allowance it is displaying, and a person who has hit the cap can still see why. `tests/connect.test.ts` ("GET /connect/usage") asserts the `usage_daily` rows and the `usage_rate` bucket are identical after the call, and that a tenant with no spend gets no row.

## Why polling, not a websocket

The counter moves only when that person's own MCP requests arrive at the Worker, which is a few times a minute at most. A push channel would mean a Durable Object per visitor, kept alive to hold a socket, for a number that changes that rarely; five-second polling is one cheap indexed read per open tab. The dashboard polls with TanStack Query (`refetchInterval: 5000`, `staleTime: 0`, and a refetch when the window regains focus) and counts down to `resetAt` locally every second, so the countdown costs no request. `GET /mcp` stays `405`: this route is a Connect route, authenticated by the browser session, and has nothing to do with the MCP transport.

## Where it is tested

`packages/core/tests/usage.test.ts` ("usageToday") for the read; `apps/mcp/tests/connect.test.ts` ("GET /connect/usage") for the shape, `401`, the foreign-origin `403`, the echoed dashboard origin, a boosted tenant and the no-charge guarantee; `apps/dashboard/tests/jsdom/usage.test.tsx` for the panel, and `apps/mcp/tests/notices.test.ts` for the sentence in tool results.
