import type { Usage } from './api';

/**
 * The shares of today's allowance at which the Worker adds a sentence to a tool result. Mirrored from
 * `USAGE_NOTICE_PERCENTS` in `packages/core/src/notices.ts` (this app imports no `@zmcp/core`); `tests/jsdom/usage.test.tsx`
 * reads that file and fails if the two differ.
 */
export const ALLOWANCE_WARNINGS = [50, 75, 90] as const;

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
