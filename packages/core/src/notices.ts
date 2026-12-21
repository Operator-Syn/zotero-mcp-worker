/**
 * Notices: the sentence a tenant reads on a call that crossed a threshold, and
 * the one write that makes it say so once.
 *
 * Two families share the mechanism and the table. `'usage'` speaks when a charge
 * carries the pool past a share of the day's allowance, and its cycle is the
 * allowance day. `'boost'` speaks when a donation boost is running out — a week,
 * three days, the last day — and its cycle is the instant that boost ends, so a
 * new donation is a new cycle and an old end instant never speaks twice.
 *
 * Everything arrives as an argument — the D1 binding, the tenant, the cycle, the
 * numbers and the instant — so nothing here reads `env` or a clock. The
 * mechanism, and why the two families need no separate tables, is in
 * `packages/core/docs/06-notices.md`.
 */

export type NoticeKind = 'usage' | 'boost';

/** The shares of the day's allowance that speak, as percentages of the limit. */
export const USAGE_NOTICE_PERCENTS = [50, 75, 90] as const;

/**
 * The threshold for an empty pool. It is not a percentage comparison: a render
 * can be refused with up to 19 units left, so a share that rounds to 100% does
 * not mean every call is refused. Only `limit - used === 0` does.
 */
export const USAGE_NOTICE_SPENT = 100;

/**
 * How close to its end a boost speaks, in milliseconds of remaining time.
 *
 * Listed in the order they are reached, so the filter below keeps them in that
 * order: seven days, three days, the last day. The urgency of a boost threshold
 * is the opposite of a usage threshold — the smaller the window, the more it
 * matters — which is why the family picks its own end of the list instead of
 * sharing one comparison.
 */
export const BOOST_NOTICE_WINDOWS = [7 * 86_400_000, 3 * 86_400_000, 86_400_000] as const;

export const NOTICE_SQL = {
  /** One statement, atomic per threshold: only the rows that did not exist come back. */
  announce: `INSERT INTO usage_notices (tenant_id, kind, threshold, cycle_key, announced_at)
SELECT ?1, ?2, value, ?3, ?4 FROM json_each(?5) WHERE true
ON CONFLICT DO NOTHING
RETURNING threshold`,
} as const;

/** Every threshold the pool has reached, ascending. An empty or unusable limit crosses none. */
export function crossedUsageThresholds(used: number, limit: number): number[] {
  if (!(limit > 0)) return [];
  const crossed: number[] = USAGE_NOTICE_PERCENTS.filter((percent) => used * 100 >= percent * limit);
  if (limit - used === 0) crossed.push(USAGE_NOTICE_SPENT);
  return crossed;
}

/**
 * Record `thresholds` as announced for this cycle and return the ones that were
 * not already on record — empty when all of them were.
 *
 * Every threshold in the list is written, so none of them can trail behind the
 * one that is spoken: a tenant who jumps from 40% to 92% gets one sentence and
 * three rows. Which of the fresh ones is spoken belongs to the family, because
 * urgency runs in opposite directions: the highest percentage is the most urgent
 * usage threshold, the smallest window the most urgent boost one.
 */
export async function recordNotices(
  db: D1Database,
  tenantId: string,
  kind: NoticeKind,
  cycleKey: string,
  thresholds: readonly number[],
  now: Date,
): Promise<number[]> {
  if (thresholds.length === 0) return [];
  const written = await db
    .prepare(NOTICE_SQL.announce)
    .bind(tenantId, kind, cycleKey, now.getTime(), JSON.stringify(thresholds))
    .all<{ threshold: number }>();
  return written.results.map((row) => row.threshold);
}

/** 7500 -> "7,500". */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function usageNoticeText(threshold: number, used: number, limit: number, resetAt: string): string {
  if (threshold === USAGE_NOTICE_SPENT) {
    return `That used the last of today's allowance. Calls are refused until ${resetAt}.`;
  }
  return `You have used ${threshold}% of today's allowance (${grouped(used)} of ${grouped(limit)}). It resets at ${resetAt}.`;
}

/**
 * What a notice function returns when it spoke: the sentence, and the exact
 * threshold and cycle that earned it, so a caller that does more than append the
 * sentence (the mail for a wall or a deadline) can key that work on the same
 * identity the `usage_notices` row already carries instead of re-deriving it.
 */
export interface SpokenNotice {
  kind: NoticeKind;
  /** The threshold spoken: a percentage or `USAGE_NOTICE_SPENT`, or a boost window in milliseconds. */
  threshold: number;
  /** The `cycle_key` the row was written under: the allowance day, or `String(boostUntil)`. */
  cycleKey: string;
  text: string;
}

export interface UsageNoticeInput {
  tenantId: string;
  /** The allowance day, `usageDay(now)`: the cycle the announcement belongs to. */
  day: string;
  /** The pool after the charge, from `UsageAllowed.used`. */
  used: number;
  /** The limit the charge was decided against, from `UsageAllowed.limit`. */
  limit: number;
  /** `UsageAllowed.resetAt`, passed through and never recomputed. */
  resetAt: string;
  now: Date;
}

/**
 * The notice to append to the call that just succeeded, or null when this
 * call crossed nothing new. Call it only for a charge that was allowed and a
 * tool that ran: the write is the announcement, and a notice recorded for a
 * result that never carried it would be lost.
 */
export async function usageNotice(db: D1Database, input: UsageNoticeInput): Promise<SpokenNotice | null> {
  const crossed = crossedUsageThresholds(input.used, input.limit);
  const fresh = await recordNotices(db, input.tenantId, 'usage', input.day, crossed, input.now);
  if (fresh.length === 0) return null;
  const threshold = Math.max(...fresh);
  return {
    kind: 'usage',
    threshold,
    cycleKey: input.day,
    text: usageNoticeText(threshold, input.used, input.limit, input.resetAt),
  };
}

/**
 * Every boost window the remaining time has entered, in the order they are
 * reached. An ended boost crosses nothing: `boost_until` in the past keeps
 * saying when it ended (#110), and a reminder about a boost that is over would
 * be a sentence about the wrong fact.
 */
export function crossedBoostThresholds(boostUntil: number | null, now: Date): number[] {
  if (boostUntil === null) return [];
  const remaining = boostUntil - now.getTime();
  if (remaining <= 0) return [];
  return BOOST_NOTICE_WINDOWS.filter((window) => remaining <= window);
}

/** The UTC calendar date of an instant: `2026-12-26`. The server has no visitor zone. */
export function utcDate(instant: number): string {
  return new Date(instant).toISOString().slice(0, 10);
}

/**
 * One sentence for every boost window, because the date is the fact and a
 * countdown is a second way to say it. The dashboard's boost line carries the
 * day count; this carries the end date into a tool result.
 */
export function boostNoticeText(boostUntil: number): string {
  return `Your donor boost ends on ${utcDate(boostUntil)}. Limits return to the base rate after that.`;
}

export interface BoostNoticeInput {
  tenantId: string;
  /** The tenant's own `boost_until`; null when it has never donated. */
  boostUntil: number | null;
  now: Date;
}

/**
 * The notice to append to a call that just succeeded, or null when this boost
 * has nothing new to say. The threshold named is the smallest fresh window, the
 * most urgent one, as the usage family names its highest percentage. The cycle key is the end instant itself, so extending
 * a boost asks the same three questions about a different end date.
 */
export async function boostNotice(db: D1Database, input: BoostNoticeInput): Promise<SpokenNotice | null> {
  const { boostUntil, now } = input;
  if (boostUntil === null) return null;
  const crossed = crossedBoostThresholds(boostUntil, now);
  if (crossed.length === 0) return null;
  const cycleKey = String(boostUntil);
  const fresh = await recordNotices(db, input.tenantId, 'boost', cycleKey, crossed, now);
  if (fresh.length === 0) return null;
  return { kind: 'boost', threshold: Math.min(...fresh), cycleKey, text: boostNoticeText(boostUntil) };
}
