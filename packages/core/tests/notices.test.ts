import { env } from 'cloudflare:test';
import {
  consumeUsage,
  crossedUsageThresholds,
  effectiveLimits,
  TenantsRepository,
  USAGE_DAILY_CAP,
  usageDay,
  usageNotice,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0006 from '../migrations/0006_usage_rate.sql?raw';
import migration0014 from '../migrations/0014_usage_notices.sql?raw';

/**
 * Usage notices (#109): the threshold arithmetic and the one write. Every case
 * drives the real charge (`consumeUsage`) and then asks for the notice with the
 * charge's own numbers, on an explicit clock, so what is proved is what the
 * gate does.
 */

const db = env.DB;
const TENANT = 'tenant-a';
const DAY_ONE = new Date('2026-12-19T09:00:00.000Z');
const DAY_TWO = new Date('2026-12-20T09:00:00.000Z');

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

const repo = () => new TenantsRepository(db);

/** Charge one read at `now` and return the sentence the gate would append, if any. */
async function readAt(now: Date, boostUntil: number | null = null): Promise<string | null> {
  const decision = await consumeUsage(db, TENANT, 'read', now, effectiveLimits(boostUntil, now));
  if (!decision.allowed) throw new Error('the charge was refused');
  return usageNotice(db, {
    tenantId: TENANT,
    day: usageDay(now),
    used: decision.used,
    limit: decision.limit,
    resetAt: decision.resetAt,
    now,
  });
}

async function rows(): Promise<number[]> {
  const found = await db
    .prepare('SELECT threshold FROM usage_notices WHERE tenant_id = ? ORDER BY threshold')
    .bind(TENANT)
    .all<{ threshold: number }>();
  return found.results.map((row) => row.threshold);
}

beforeEach(async () => {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS usage_notices'),
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(
    [
      ...statements(migration0001),
      ...statements(migration0003),
      ...statements(migration0006),
      ...statements(migration0014),
    ].map((sql) => db.prepare(sql)),
  );
  const account = await repo().createAccount({ authIssuer: 'https://auth.example', authSubject: 'subject-a' });
  await repo().createTenant({ id: TENANT, accountId: account.id });
});

describe('usage notices', () => {
  it('says nothing and writes nothing at 40%', async () => {
    await repo().incrementUsage(TENANT, 3_999, DAY_ONE);

    expect(await readAt(DAY_ONE)).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it('announces 50% exactly once, with one row', async () => {
    await repo().incrementUsage(TENANT, 5_499, DAY_ONE);

    expect(await readAt(DAY_ONE)).toBe(
      "You have used 50% of today's allowance (5,500 of 10,000). It resets at 2026-12-20T00:00:00.000Z.",
    );
    expect(await rows()).toEqual([50]);
  });

  it('counts exactly half as crossed, and one unit short as not', async () => {
    expect(crossedUsageThresholds(5_000, USAGE_DAILY_CAP)).toEqual([50]);
    expect(crossedUsageThresholds(4_999, USAGE_DAILY_CAP)).toEqual([]);
  });

  it('is silent on a second call the same day', async () => {
    await repo().incrementUsage(TENANT, 5_499, DAY_ONE);
    await readAt(DAY_ONE);

    expect(await readAt(DAY_ONE)).toBeNull();
    expect(await rows()).toEqual([50]);
  });

  it('collapses a jump from 40% to 92% into one sentence and three rows', async () => {
    await repo().incrementUsage(TENANT, 4_000, DAY_ONE);
    await repo().incrementUsage(TENANT, 5_199, DAY_ONE);

    expect(await readAt(DAY_ONE)).toBe(
      "You have used 90% of today's allowance (9,200 of 10,000). It resets at 2026-12-20T00:00:00.000Z.",
    );
    expect(await rows()).toEqual([50, 75, 90]);
    expect(await readAt(DAY_ONE)).toBeNull();
  });

  it('speaks the spent sentence on the charge that leaves remaining === 0, and only then', async () => {
    await repo().incrementUsage(TENANT, USAGE_DAILY_CAP - 2, DAY_ONE);

    expect(await readAt(DAY_ONE)).toContain('90%');
    expect(await readAt(DAY_ONE)).toBe(
      "That used the last of today's allowance. Calls are refused until 2026-12-20T00:00:00.000Z.",
    );
    expect(await rows()).toEqual([50, 75, 90, 100]);
    const next = await consumeUsage(db, TENANT, 'read', DAY_ONE);
    expect(next.allowed).toBe(false);
  });

  it('never claims the pool is spent while a charge still fits', async () => {
    // 3 left: a render is refused, a read is not. 9,997 is 99.97% and still not "spent".
    await repo().incrementUsage(TENANT, USAGE_DAILY_CAP - 4, DAY_ONE);

    const sentence = await readAt(DAY_ONE);
    expect(sentence).toContain('90%');
    expect(await rows()).toEqual([50, 75, 90]);
    expect(crossedUsageThresholds(9_997, USAGE_DAILY_CAP)).not.toContain(100);
    const render = await consumeUsage(db, TENANT, 'render', DAY_ONE);
    expect(render.allowed).toBe(false);
    expect(await rows()).toEqual([50, 75, 90]);
  });

  it('speaks the same thresholds again when the day rolls over', async () => {
    await repo().incrementUsage(TENANT, 5_499, DAY_ONE);
    await readAt(DAY_ONE);
    await repo().incrementUsage(TENANT, 5_499, DAY_TWO);

    expect(await readAt(DAY_TWO)).toContain('50%');
    const cycles = await db
      .prepare('SELECT cycle_key FROM usage_notices ORDER BY cycle_key')
      .all<{ cycle_key: string }>();
    expect(cycles.results.map((row) => row.cycle_key)).toEqual(['2026-12-19', '2026-12-20']);
  });

  it('does not re-announce a threshold when a boost moves the limit mid-day', async () => {
    await repo().incrementUsage(TENANT, 7_499, DAY_ONE);
    expect(await readAt(DAY_ONE)).toContain('75%');

    const boostUntil = DAY_ONE.getTime() + 86_400_000;
    // 7,501 of 20,000 is 37%: nothing crossed.
    expect(await readAt(DAY_ONE, boostUntil)).toBeNull();
    // Climbing back through 50% and 75% of the doubled limit announces what is new there, once.
    await repo().incrementUsage(TENANT, 7_500, DAY_ONE);
    expect(await readAt(DAY_ONE, boostUntil)).toBeNull();
    expect(await rows()).toEqual([50, 75]);
  });
});
