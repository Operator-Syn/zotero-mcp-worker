/**
 * Usage notices: the sentence a tenant reads when a call carries it past a
 * share of the day's allowance, and the one write that makes it say so once.
 *
 * Everything arrives as an argument — the D1 binding, the tenant, the cycle,
 * the pool after the charge and the instant — so nothing here reads `env` or a
 * clock. The mechanism is in `packages/core/docs/06-notices.md`.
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
 * Record `thresholds` as announced for this cycle and return the most urgent
 * one that was not already on record, or null when all of them were.
 *
 * The less urgent ones are recorded by the same write and never spoken: a
 * tenant who jumps from 40% to 92% hears one sentence, not three.
 */
export async function recordNotices(
  db: D1Database,
  tenantId: string,
  kind: NoticeKind,
  cycleKey: string,
  thresholds: readonly number[],
  now: Date,
): Promise<number | null> {
  if (thresholds.length === 0) return null;
  const written = await db
    .prepare(NOTICE_SQL.announce)
    .bind(tenantId, kind, cycleKey, now.getTime(), JSON.stringify(thresholds))
    .all<{ threshold: number }>();
  const fresh = written.results.map((row) => row.threshold);
  return fresh.length === 0 ? null : Math.max(...fresh);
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
 * The sentence to append to the call that just succeeded, or null when this
 * call crossed nothing new. Call it only for a charge that was allowed and a
 * tool that ran: the write is the announcement, and a notice recorded for a
 * result that never carried it would be lost.
 */
export async function usageNotice(db: D1Database, input: UsageNoticeInput): Promise<string | null> {
  const crossed = crossedUsageThresholds(input.used, input.limit);
  const threshold = await recordNotices(db, input.tenantId, 'usage', input.day, crossed, input.now);
  if (threshold === null) return null;
  return usageNoticeText(threshold, input.used, input.limit, input.resetAt);
}
