import type { Usage } from './api';

/**
 * The shares of today's allowance at which the Worker adds a sentence to a tool result. Mirrored from
 * `USAGE_NOTICE_PERCENTS` in `packages/core/src/notices.ts` (this app imports no `@zmcp/core`); `tests/jsdom/usage.test.tsx`
 * reads that file and fails if the two differ.
 */
/**
 * How long an ended boost still earns a sentence, in milliseconds: a week.
 *
 * The window is elapsed milliseconds and has no zone, while the date printed inside the sentence is the
 * visitor's own (`calendarDate`); near a zone boundary the line can therefore go a few hours either side of the
 * local "week since that date" a person would count, which is cosmetic and not worth a second clock.
 *
 * Display only, and deliberately the dashboard's own number rather than a mirrored one — the Worker says nothing
 * about a boost that has ended, and `tenants.boost_until` keeps its value either way. Seven days is roughly the
 * window in which a person notices that limits halved and wonders why; after it the line is history that answers
 * nothing on the screen, and it disappears, which makes a lapsed tenant read exactly like one that never donated
 * (issue #128). A new donation moves `boost_until` forward, so every live line comes back on its own.
 */
export const BOOST_ENDED_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;

export const ALLOWANCE_WARNINGS = [50, 75, 90] as const;

/**
 * How many times a donation multiplies the daily allowance. Mirrored from `BOOST_MULTIPLIER` in
 * `packages/core/src/tenants.ts` (this app imports no `@zmcp/core`); `tests/jsdom/usage.test.tsx` reads that file and fails
 * if the two differ. The Worker sends only the limit that applies now, so while a boost is live the everyday limit the
 * person goes back to is that limit divided by this.
 */
export const BOOST_MULTIPLIER = 2;

/** The everyday daily limit, worked out from the boosted one the usage route reports while a boost is live. */
export function everydayLimit(boostedLimit: number): number {
  return Math.floor(boostedLimit / BOOST_MULTIPLIER);
}

const SPENT = "Today's allowance is spent. Calls are refused until it resets.";

const WARNING_COPY: Readonly<Record<(typeof ALLOWANCE_WARNINGS)[number], string>> = {
  50: "You are halfway through today's allowance.",
  75: "Three quarters of today's allowance is used.",
  90: "Most of today's allowance is used.",
};

/**
 * The one line to show under the meter, or null below the first threshold. Spent is `remaining === 0`, never a
 * percentage: one pooled budget can refuse a render with up to 19 units left, so 100% is not the same fact as empty.
 * The highest threshold reached wins. Shares are compared exactly (`used * 100 >= percent * limit`), as the Worker
 * does, so the panel never warns before the server would have.
 */
export function allowanceWarning(usage: Pick<Usage, 'used' | 'limit' | 'remaining'>): string | null {
  if (usage.limit <= 0) return null;
  if (usage.remaining === 0) return SPENT;
  for (const percent of [...ALLOWANCE_WARNINGS].reverse()) {
    if (usage.used * 100 >= percent * usage.limit) return WARNING_COPY[percent];
  }
  return null;
}
