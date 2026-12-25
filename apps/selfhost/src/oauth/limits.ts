/**
 * Request budgets for the OAuth endpoints a stranger can reach.
 *
 * Registering a client, opening the consent page, returning from Google and exchanging a code all answer callers who
 * have no credential yet, and each does work or writes state. A token bucket per endpoint bounds that work. The
 * buckets are global rather than per caller: this server sits behind a reverse proxy, and it reads no `X-Forwarded-*`
 * header (a caller could write its own), so it cannot tell two callers apart. The cost of that is stated in the guide:
 * a flood can use up a budget and make a real client wait, and it can never get a code or a token by doing so.
 */

export interface Limit {
  /** The burst allowed at once. */
  capacity: number;
  refillPerSecond: number;
}

export const OAUTH_LIMITS = {
  /** Dynamic registration stores a record for a stranger: ten at once, then one every half minute. */
  register: { capacity: 10, refillPerSecond: 1 / 30 },
  /** The consent page and the decision on it: a person opens it a few times, one tab at a time. */
  authorize: { capacity: 30, refillPerSecond: 0.5 },
  /** The return from Google. Each valid one makes two requests to Google; an invalid one stops at the state check. */
  callback: { capacity: 30, refillPerSecond: 0.5 },
  /** Code exchange and refresh. A connector refreshes about hourly. */
  token: { capacity: 60, refillPerSecond: 2 },
} as const satisfies Record<string, Limit>;

export type LimitName = keyof typeof OAUTH_LIMITS;

interface Bucket {
  tokens: number;
  at: number;
}

export class RateLimits<Name extends string = LimitName> {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limits: Record<Name, Limit> = OAUTH_LIMITS as unknown as Record<Name, Limit>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Null when the request may go ahead; otherwise the whole seconds to wait before one may. */
  take(name: Name): number | null {
    const limit = this.limits[name];
    if (limit === undefined) throw new Error(`no request budget is set for ${String(name)}`);
    const now = this.now();
    const bucket = this.buckets.get(name) ?? { tokens: limit.capacity, at: now };
    // A clock set backwards must not mint tokens or freeze the bucket: elapsed time is never negative.
    const elapsed = Math.max(0, now - bucket.at) / 1000;
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + elapsed * limit.refillPerSecond);
    bucket.at = now;
    this.buckets.set(name, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return null;
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / limit.refillPerSecond));
  }
}
