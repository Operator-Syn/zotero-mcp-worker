# Usage notices: telling a tenant where the day stands

A tenant who spends the day's allowance learns about it from a `429`, which is the worst moment to
learn it. A notice is one sentence appended to a tool result that succeeded, the first time a call
carries the pool past 50%, 75%, 90% and empty. This page owns the mechanism; the Worker's side,
what a client sees, is in `apps/mcp/docs/11-usage-display.md`.

## The table

`migrations/0014_usage_notices.sql` adds `usage_notices`, one row per announcement already made:
`(tenant_id, kind, threshold, cycle_key)` is the primary key and `announced_at` is epoch
milliseconds. The row is the memory, and the insert that creates it is the announcement, so two
concurrent calls that cross the same threshold cannot both speak. `kind` is `'usage'` or `'boost'`;
the boost reminders (#28, #110) will reuse the table rather than add a second one, and nothing
writes `'boost'` yet.

`cycle_key` is what makes the notice come back. For `'usage'` it is the allowance day, the same
`usageDay()` string the counters use, so yesterday's rows never silence today's and no job deletes
anything. Rows cascade with the tenant.

## The arithmetic

`crossedUsageThresholds(used, limit)` lists what the pool has reached. The percentages (50, 75, 90)
compare `used * 100 >= percent * limit` in integers, so exactly half counts and one unit short does
not. The spent threshold, 100, is **not** a percentage: it is `limit - used === 0`. The pool is one
budget and a render costs 20, so a render is refused with up to 19 units still left; a share that
rounds to 100% therefore does not mean every call is refused, and a notice that said "last of
today's allowance" while a read still fits would be false. Only an empty pool is spent.

## One write, one sentence

`recordNotices` inserts every crossed threshold in a single statement, `INSERT ... SELECT FROM
json_each(?) ... ON CONFLICT DO NOTHING RETURNING threshold`, so the JSON list is the only variable
part and the SQL stays a constant. The rows that come back are the ones that were new. The highest
of them is returned and nothing else: everything less urgent is already recorded by the same write,
which is the anti-spam rule. A tenant who comes back after a quiet week and jumps from 40% to 92%
hears one sentence about 90%, and a second call at 93% hears nothing.

A boost that arrives mid-day moves the limit, so the same `used` is a smaller share. Nothing needs
to handle that: a threshold already on record for the day stays silent when the new limit crosses
it again, and one not yet reached speaks when it is.

## The wording

`usageNoticeText` is the only place the sentences are written, with a plain comma as the thousands
separator. `resetAt` is the instant the charge already returned and is never recomputed here.

- `You have used 75% of today's allowance (7,500 of 10,000). It resets at 2026-12-20T00:00:00.000Z.`
- `That used the last of today's allowance. Calls are refused until 2026-12-20T00:00:00.000Z.`

The percentage in the first is the threshold that was crossed, and the numbers are the real pool,
so a jump to 9,200 says "90%" and "9,200 of 10,000".

## The caller's side of the contract

`usageNotice` takes the D1 binding and the charge's own numbers and reads no `env` and no clock. It
must be called only for a charge that was allowed and a tool that ran: the write spends the
announcement, so one made for a result that never carried it is lost. A refused charge is never an
input, which is why no state of the pool can make a refusal speak.

## The second family: a boost that is running out

`kind = 'boost'` is the same mechanism asked about a donation instead of a day (issue #109). It was
reserved by `0014` from the start — **there is no `boost_notices` table and there must not be one**:
the row key already carries `kind`, so two families share one table without either silencing the
other, and a second table would be two copies of one rule.

The windows are `BOOST_NOTICE_WINDOWS` in `src/notices.ts`: seven days, three days, the last day,
stored in milliseconds of remaining time because that is what `threshold` already holds.

- **The cycle is the end instant**, `String(boostUntil)`. A new donation extends `boost_until`, which
  is a different cycle, so the same three questions can be asked again about a new date. Two boosts
  ending on the same instant are the same cycle, which is correct: nobody had two of them.
- **Urgency runs the other way.** The usage family speaks its _highest_ fresh percentage; the boost
  family speaks its _smallest_ fresh window. Which end of the list is urgent belongs to the family,
  so `recordNotices` returns the fresh rows and each caller picks.
- **A boost that has ended crosses nothing.** `boost_until` in the past is a fact the dashboard reports
  (#110) and a reminder about it would be a sentence about the wrong thing, so the guard is
  `remaining <= 0`.
- **One sentence, and it is the date**: `Your donor boost ends on 2026-12-26. Limits return to the base
  rate after that.` All three windows say the same thing, because the threshold decides _when_ it
  speaks rather than what it says, and a countdown in two places would be two ways to be wrong. The
  date is UTC, `toISOString().slice(0, 10)`: the server has no visitor zone, and the dashboard's own
  line already carries the local calendar date and the day count.

## What a notice names

`usageNotice` and `boostNotice` return a `SpokenNotice`, `{ kind, threshold, cycleKey, text }`, or null
(issue #138). The sentence is unchanged, and so are the rows written; what is new is that the answer
carries the identity the row already had. The threshold is the one spoken — the highest fresh percentage
or `USAGE_NOTICE_SPENT` for the usage family, the smallest fresh window for the boost family — and the
cycle key is what the row was written under, `usageDay(now)` or `String(boostUntil)`.

It exists because the Worker mails two of the notices (the allowance spent, the last day of a boost; see
`packages/core/docs/08-mail.md`) and keys each mail on `(threshold, cycle)`. A caller handed only the string
would have to re-derive both from the same numbers, and a second derivation is a second place to disagree
with the row. `utcDate` is exported for the same reason: the mail's date is the notice's date.

## Where it is tested

`packages/core/tests/notices.test.ts` drives the real `consumeUsage` into the notice on an explicit
clock: silence at 40%, the 50% boundary, a second call, the 40% to 92% collapse, the spent sentence
and the refusal after it, a pool with 3 left, the day rollover and a boost mid-day.
`apps/mcp/tests/notices.test.ts` proves the same through the Worker, and the boost family adds: eight
days out silent and exactly seven days speaking, one sentence per window across many calls, a tenant
returning with hours left hearing one sentence and having all three recorded, a second donation
speaking again, an ended boost silent, and the two families not silencing each other.
