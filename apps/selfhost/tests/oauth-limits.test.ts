import { describe, expect, it } from 'bun:test';
import { OAUTH_LIMITS, RateLimits } from '../src/oauth/limits';

/**
 * The registration, authorization, callback and token endpoints answer callers with no credential, so each has a
 * budget. The budgets are global, not per caller: behind a reverse proxy this server cannot tell callers apart without
 * trusting a forwarded header, and trusting one would let a caller choose its own identity.
 */

describe('the request budgets', () => {
  it('allows a burst up to the capacity, then says how long to wait', () => {
    let now = 0;
    const limits = new RateLimits({ register: { capacity: 3, refillPerSecond: 1 } }, () => now);
    expect([limits.take('register'), limits.take('register'), limits.take('register')]).toEqual([null, null, null]);
    expect(limits.take('register')).toBe(1);
    now += 400;
    expect(limits.take('register')).toBe(1);
  });

  it('refills over time and lets a request through once a whole token has come back', () => {
    let now = 0;
    const limits = new RateLimits({ token: { capacity: 2, refillPerSecond: 0.5 } }, () => now);
    limits.take('token');
    limits.take('token');
    expect(limits.take('token')).toBe(2);
    now += 1_999;
    expect(limits.take('token')).not.toBeNull();
    now += 2;
    expect(limits.take('token')).toBeNull();
    expect(limits.take('token')).not.toBeNull();
  });

  it('never banks more than the capacity, however long it was idle', () => {
    let now = 0;
    const limits = new RateLimits({ token: { capacity: 2, refillPerSecond: 10 } }, () => now);
    now += 10 ** 9;
    expect([limits.take('token'), limits.take('token')]).toEqual([null, null]);
    expect(limits.take('token')).not.toBeNull();
  });

  it('rounds the wait up to a whole second, and never says zero', () => {
    const now = 0;
    const limits = new RateLimits({ token: { capacity: 1, refillPerSecond: 100 } }, () => now);
    limits.take('token');
    expect(limits.take('token')).toBe(1);
    const slow = new RateLimits({ token: { capacity: 1, refillPerSecond: 1 / 90 } }, () => now);
    slow.take('token');
    expect(slow.take('token')).toBe(90);
  });

  it('keeps one budget per endpoint, so a flood on one never starves another', () => {
    const now = 0;
    const limits = new RateLimits(
      { register: { capacity: 1, refillPerSecond: 0.001 }, token: { capacity: 1, refillPerSecond: 0.001 } },
      () => now,
    );
    expect(limits.take('register')).toBeNull();
    expect(limits.take('register')).not.toBeNull();
    expect(limits.take('token')).toBeNull();
  });

  it('is in step with the clock going backwards, as when it is set', () => {
    let now = 10_000;
    const limits = new RateLimits({ token: { capacity: 1, refillPerSecond: 1 } }, () => now);
    limits.take('token');
    now = 0;
    expect(limits.take('token')).not.toBeNull();
    now = 5_000;
    expect(limits.take('token')).toBeNull();
  });

  it('ships budgets a person will not meet and a flood will', () => {
    for (const limit of Object.values(OAUTH_LIMITS)) {
      expect(limit.capacity).toBeGreaterThanOrEqual(5);
      expect(limit.capacity).toBeLessThanOrEqual(100);
      expect(limit.refillPerSecond).toBeGreaterThan(0);
      expect(limit.refillPerSecond * 3600).toBeLessThanOrEqual(10_000);
    }
    expect(Object.keys(OAUTH_LIMITS).sort()).toEqual(['authorize', 'callback', 'register', 'token']);
    // Registering a client is the rarest act and the one that stores the most for a stranger: the tightest budget.
    expect(OAUTH_LIMITS.register.refillPerSecond).toBeLessThan(OAUTH_LIMITS.token.refillPerSecond);
  });

  it('refuses an endpoint it has no budget for, rather than letting it through unmetered', () => {
    const limits = new RateLimits({ token: { capacity: 1, refillPerSecond: 1 } });
    expect(() => limits.take('register' as never)).toThrow(/register/);
  });
});
