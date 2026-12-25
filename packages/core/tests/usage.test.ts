import { env } from 'cloudflare:test';
import {
  BASE_LIMITS,
  BOOST_DURATION_DAYS,
  BOOST_MULTIPLIER,
  consumeRate,
  consumeUsage,
  effectiveLimits,
  RATE_BURST,
  RATE_REFILL_PER_SECOND,
  TenantsRepository,
  USAGE_DAILY_CAP,
  USAGE_READ_WEIGHT,
  USAGE_RENDER_WEIGHT,
  usageDay,
  usageReset,
  usageToday,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migrationSql from '../migrations/0001_tenants.sql?raw';
import boostMigrationSql from '../migrations/0003_tenant_boost.sql?raw';
import rateMigrationSql from '../migrations/0006_usage_rate.sql?raw';

/**
 * Slice m4-cap-enforcement: the daily cap check in `@zmcp/core`.
 *
 * The cases are the brief's, in order: a charge under the cap moves the counter
 * by exactly its weight; a charge at the cap is refused with the next boundary
 * and moves nothing; reads and renders are independent counters; the reset is
 * the next boundary for a non-UTC offset and not `now + 24h`; and a new day
 * starts at zero while the old row remains readable. D1 survives across tests
 * in this runtime, so every test starts from no schema.
 */

const db = env.DB;
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const CREATED_AT = '2026-12-19T00:00:00.000Z';

function migrationStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function dropSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
}

/** The migrations, in order: 0003 alters and `usage_rate` references `tenants`, so 0001 comes first. */
async function applySchema(): Promise<void> {
  const statements = [
    ...migrationStatements(migrationSql),
    ...migrationStatements(boostMigrationSql),
    ...migrationStatements(rateMigrationSql),
  ];
  await db.batch(statements.map((statement) => db.prepare(statement)));
}

function repository(): TenantsRepository {
  return new TenantsRepository(db);
}

async function seedTenant(repo: TenantsRepository, tenantId: string): Promise<void> {
  const account = await repo.createAccount({
    authIssuer: 'https://auth.example',
    authSubject: `subject-${tenantId}`,
    createdAt: CREATED_AT,
  });
  await repo.createTenant({ id: tenantId, accountId: account.id, createdAt: CREATED_AT });
}

describe('daily caps', () => {
  beforeEach(async () => {
    await dropSchema();
    await applySchema();
    await seedTenant(repository(), TENANT_A);
  });

  it('case 1: a charge under the cap is allowed and moves the counter by exactly its weight', async () => {
    const repo = repository();
    const now = new Date('2026-12-19T12:00:00.000Z');

    await expect(consumeUsage(db, TENANT_A, 'read', now)).resolves.toMatchObject({
      allowed: true,
      kind: 'read',
      used: 1,
      limit: USAGE_DAILY_CAP,
      resetAt: '2026-12-20T00:00:00.000Z',
    });
    // The pool after the render is the read that came first plus this render: one budget, two rows.
    await expect(consumeUsage(db, TENANT_A, 'render', now)).resolves.toMatchObject({
      allowed: true,
      kind: 'render',
      used: USAGE_READ_WEIGHT + USAGE_RENDER_WEIGHT,
      limit: USAGE_DAILY_CAP,
    });

    await expect(repo.getUsage(TENANT_A, now)).resolves.toBe(1);
    await expect(repo.getUsage(TENANT_A, now, 'render')).resolves.toBe(USAGE_RENDER_WEIGHT);
  });

  it('case 2: a charge at the cap is refused with the reset instant and moves nothing', async () => {
    const repo = repository();
    const now = new Date('2026-12-19T12:00:00.000Z');
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP, now);

    const decision = await consumeUsage(db, TENANT_A, 'read', now);
    expect(decision).toMatchObject({
      allowed: false,
      kind: 'read',
      weight: 1,
      limit: USAGE_DAILY_CAP,
      resetAt: '2026-12-20T00:00:00.000Z',
      retryAfterSeconds: 12 * 60 * 60,
    });
    await expect(repo.getUsage(TENANT_A, now)).resolves.toBe(USAGE_DAILY_CAP);
  });

  it('case 3: reads and renders draw on one pooled budget', async () => {
    const repo = repository();
    const now = new Date('2026-12-19T12:00:00.000Z');

    // The reads spent the whole pool, so neither a read nor a render fits.
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP, now);
    await expect(consumeUsage(db, TENANT_A, 'read', now)).resolves.toMatchObject({ allowed: false });
    await expect(consumeUsage(db, TENANT_A, 'render', now)).resolves.toMatchObject({ allowed: false });

    // The same the other way round: renders spent the pool (500 * 20), so a one-read charge is refused.
    await seedTenant(repo, TENANT_B);
    await repo.incrementUsage(TENANT_B, USAGE_DAILY_CAP, now, 'render');
    await expect(consumeUsage(db, TENANT_B, 'render', now)).resolves.toMatchObject({ allowed: false });
    await expect(consumeUsage(db, TENANT_B, 'read', now)).resolves.toMatchObject({ allowed: false });
  });

  it('case 4: the reset is the next boundary for a non-midnight-UTC boundary, not now + 24h', () => {
    const now = new Date('2026-12-19T20:00:00.000Z');

    // UTC+8: the local day is already 2026-12-20, so the reset is 16:00Z.
    expect(usageDay(now, 480)).toBe('2026-12-20');
    expect(usageReset(now, 480).toISOString()).toBe('2026-12-20T16:00:00.000Z');
    expect(usageReset(now, 480).getTime()).not.toBe(now.getTime() + 24 * 60 * 60 * 1000);

    // At the boundary itself, the reset is the following boundary.
    expect(usageReset(new Date('2026-12-20T16:00:00.000Z'), 480).toISOString()).toBe('2026-12-21T16:00:00.000Z');
  });

  it('case 5: a new day starts at zero and the old day row stays readable', async () => {
    const repo = repository();
    const before = new Date('2026-12-19T23:00:00.000Z');
    const after = new Date('2026-12-20T00:01:00.000Z');

    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP, before);
    await expect(repo.getUsage(TENANT_A, before)).resolves.toBe(USAGE_DAILY_CAP);
    await expect(repo.getUsage(TENANT_A, after)).resolves.toBe(0);

    await expect(consumeUsage(db, TENANT_A, 'read', after)).resolves.toMatchObject({ allowed: true, used: 1 });
    await expect(repo.getUsage(TENANT_A, before)).resolves.toBe(USAGE_DAILY_CAP);
  });
});

describe('one pooled daily budget', () => {
  const NOW = new Date('2026-12-19T12:00:00.000Z');
  /** A small cap so a read and a render can fill it exactly: 1 + 20. */
  const POOL = { ...BASE_LIMITS, dailyCap: USAGE_READ_WEIGHT + USAGE_RENDER_WEIGHT };

  beforeEach(async () => {
    await dropSchema();
    await applySchema();
    await seedTenant(repository(), TENANT_A);
    await seedTenant(repository(), TENANT_B);
  });

  async function rows(tenantId: string): Promise<{ day: string; weight: number }[]> {
    const result = await db
      .prepare('SELECT day, weight FROM usage_daily WHERE tenant_id = ? ORDER BY day')
      .bind(tenantId)
      .all<{ day: string; weight: number }>();
    return result.results;
  }

  it('case 1: a read then a render fill the pool exactly, and the meter reads 100% at the refusal', async () => {
    await expect(consumeUsage(db, TENANT_A, 'read', NOW, POOL)).resolves.toMatchObject({
      allowed: true,
      used: USAGE_READ_WEIGHT,
      limit: POOL.dailyCap,
    });
    await expect(consumeUsage(db, TENANT_A, 'render', NOW, POOL)).resolves.toMatchObject({
      allowed: true,
      used: POOL.dailyCap,
      limit: POOL.dailyCap,
    });

    // The pool is exactly full, not over.
    const spent = await usageToday(db, TENANT_A, NOW);
    expect(spent.readCalls + spent.renderUnits).toBe(POOL.dailyCap);

    const refused = await consumeUsage(db, TENANT_A, 'read', NOW, POOL);
    expect(refused).toMatchObject({ allowed: false, kind: 'read', weight: USAGE_READ_WEIGHT, limit: POOL.dailyCap });

    // Issue #114's acceptance: refused, and the meter at that instant is 100% — not 120%, not 60%.
    const meter = await usageToday(db, TENANT_A, NOW);
    expect(meter.readCalls + meter.renderUnits).toBe(POOL.dailyCap);
    expect((meter.readCalls + meter.renderUnits) / POOL.dailyCap).toBe(1);
  });

  it('case 2: the two rows are the breakdown of the pool, and they still add up to it', async () => {
    await consumeUsage(db, TENANT_A, 'read', NOW, POOL);
    const render = await consumeUsage(db, TENANT_A, 'render', NOW, POOL);
    expect(render.allowed).toBe(true);
    if (!render.allowed) throw new Error('unreachable: the pool had room');

    const { readCalls, renderUnits } = await usageToday(db, TENANT_A, NOW);
    expect(readCalls).toBe(USAGE_READ_WEIGHT);
    expect(renderUnits).toBe(USAGE_RENDER_WEIGHT);
    expect(readCalls + renderUnits).toBe(render.used);

    // The keys are unchanged: the render still lives under `<day>:render`, so a migration is not needed.
    await expect(rows(TENANT_A)).resolves.toEqual([
      { day: '2026-12-19', weight: USAGE_READ_WEIGHT },
      { day: '2026-12-19:render', weight: USAGE_RENDER_WEIGHT },
    ]);
  });

  it('case 3: a refusal moves nothing, on either row', async () => {
    await consumeUsage(db, TENANT_A, 'read', NOW, POOL);
    await consumeUsage(db, TENANT_A, 'render', NOW, POOL);
    const before = await rows(TENANT_A);
    expect(before.reduce((total, row) => total + row.weight, 0)).toBe(POOL.dailyCap);

    await expect(consumeUsage(db, TENANT_A, 'render', NOW, POOL)).resolves.toMatchObject({ allowed: false });
    await expect(consumeUsage(db, TENANT_A, 'read', NOW, POOL)).resolves.toMatchObject({ allowed: false });

    await expect(rows(TENANT_A)).resolves.toEqual(before);
  });

  it('case 4: two concurrent charges of different kinds cannot both take the last room', async () => {
    // One read and one render fit a pool of 21 only if nothing else is in it; concurrently they do not.
    const limits = { ...BASE_LIMITS, dailyCap: USAGE_RENDER_WEIGHT };
    const decisions = await Promise.all([
      consumeUsage(db, TENANT_A, 'render', NOW, limits),
      consumeUsage(db, TENANT_A, 'read', NOW, limits),
    ]);

    // Exactly one of them is admitted: the guard reads both rows in the same statement.
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(1);
    const spent = await usageToday(db, TENANT_A, NOW);
    expect(spent.readCalls + spent.renderUnits).toBeLessThanOrEqual(limits.dailyCap);
  });

  it('case 5: a fresh row cannot be inserted past a full pool', async () => {
    // The renders alone hold the whole pool, so the day's plain key has no room for its first read.
    await repository().incrementUsage(TENANT_A, POOL.dailyCap, NOW, 'render');

    await expect(consumeUsage(db, TENANT_A, 'read', NOW, POOL)).resolves.toMatchObject({ allowed: false });
    await expect(rows(TENANT_A)).resolves.toEqual([{ day: '2026-12-19:render', weight: POOL.dailyCap }]);
  });

  it('case 6: a render refused short of the cap leaves the meter short of it, never at it', async () => {
    // The base cap, because this is the case a threshold alert gets wrong: 9,995 + 20 > 10,000, so
    // the refusal arrives with the pool five short of the cap and `remaining` of 5.
    const limits = { ...BASE_LIMITS };
    await repository().incrementUsage(TENANT_A, limits.dailyCap - 5, NOW, 'read');

    await expect(consumeUsage(db, TENANT_A, 'render', NOW, limits)).resolves.toMatchObject({
      allowed: false,
      kind: 'render',
      weight: USAGE_RENDER_WEIGHT,
    });

    const meter = await usageToday(db, TENANT_A, NOW);
    const used = meter.readCalls + meter.renderUnits;
    expect(used).toBe(limits.dailyCap - 5);
    // Never over the cap — the issue's "not 120%" — and the share still rounds to 100%.
    expect(used).toBeLessThan(limits.dailyCap);
    expect(used / limits.dailyCap).toBeGreaterThan(0.99);
    // The invariant a threshold has to use is this one; `used === limit` is false here, which is why
    // #113/#115/#116 must not be built on equality.
    expect(used + USAGE_RENDER_WEIGHT).toBeGreaterThan(limits.dailyCap);
  });
});

describe('a batch is priced in one statement', () => {
  const NOW = new Date('2026-12-19T12:00:00.000Z');
  /** Room for exactly one read and one render: 1 + 20. */
  const POOL = { ...BASE_LIMITS, dailyCap: USAGE_READ_WEIGHT + USAGE_RENDER_WEIGHT };
  const ROOMY = { ...BASE_LIMITS, dailyCap: 100 };

  beforeEach(async () => {
    await dropSchema();
    await applySchema();
    await seedTenant(repository(), TENANT_A);
    await seedTenant(repository(), TENANT_B);
  });

  async function rows(tenantId: string): Promise<{ day: string; weight: number }[]> {
    const result = await db
      .prepare('SELECT day, weight FROM usage_daily WHERE tenant_id = ? ORDER BY day')
      .bind(tenantId)
      .all<{ day: string; weight: number }>();
    return result.results;
  }

  async function bucket(tenantId: string): Promise<{ tokens: number; updated_at: number } | null> {
    return db
      .prepare('SELECT tokens, updated_at FROM usage_rate WHERE tenant_id = ?')
      .bind(tenantId)
      .first<{ tokens: number; updated_at: number }>();
  }

  it('issue #226: a batch whose last entry would overflow the cap leaves the rows byte-identical', async () => {
    // One read already spent, so the pool is one short of a full render: a loop
    // over the entries would charge the render and then be refused on the read,
    // leaving the render charged although nothing ran. The batch is priced as a
    // whole (1 + 20 = 21, pool 1, cap 21 -> 22 > 21) and moves nothing.
    await repository().incrementUsage(TENANT_A, USAGE_READ_WEIGHT, NOW);
    const before = await rows(TENANT_A);

    const decision = await consumeUsage(db, TENANT_A, ['render', 'read'], NOW, POOL);

    expect(decision).toMatchObject({
      allowed: false,
      kind: 'render',
      weight: USAGE_RENDER_WEIGHT + USAGE_READ_WEIGHT,
      limit: POOL.dailyCap,
      resetAt: '2026-12-20T00:00:00.000Z',
    });
    await expect(rows(TENANT_A)).resolves.toEqual(before);
  });

  it('a batch that fits charges the exact sum and reports the pooled used', async () => {
    const decision = await consumeUsage(db, TENANT_A, ['read', 'render'], NOW, POOL);

    expect(decision).toMatchObject({
      allowed: true,
      kind: 'render',
      used: USAGE_READ_WEIGHT + USAGE_RENDER_WEIGHT,
      limit: POOL.dailyCap,
    });
    const spent = await usageToday(db, TENANT_A, NOW);
    expect(spent).toEqual({ readCalls: USAGE_READ_WEIGHT, renderUnits: USAGE_RENDER_WEIGHT });
    await expect(rows(TENANT_A)).resolves.toEqual([
      { day: '2026-12-19', weight: USAGE_READ_WEIGHT },
      { day: '2026-12-19:render', weight: USAGE_RENDER_WEIGHT },
    ]);
  });

  it('a mixed batch writes both rows; a read-only batch writes only the read row', async () => {
    await expect(consumeUsage(db, TENANT_A, ['read', 'read', 'read'], NOW, ROOMY)).resolves.toMatchObject({
      allowed: true,
      kind: 'read',
      used: 3,
    });
    await expect(rows(TENANT_A)).resolves.toEqual([{ day: '2026-12-19', weight: 3 }]);

    await expect(consumeUsage(db, TENANT_B, ['render', 'render', 'read'], NOW, ROOMY)).resolves.toMatchObject({
      allowed: true,
      kind: 'render',
      used: 2 * USAGE_RENDER_WEIGHT + USAGE_READ_WEIGHT,
    });
    await expect(rows(TENANT_B)).resolves.toEqual([
      { day: '2026-12-19', weight: 1 },
      { day: '2026-12-19:render', weight: 2 * USAGE_RENDER_WEIGHT },
    ]);
  });

  it('consumeRate takes a batch total in one draw', async () => {
    await expect(consumeRate(db, TENANT_A, ['read', 'render', 'read'], NOW)).resolves.toMatchObject({
      allowed: true,
      kind: 'render',
      weight: USAGE_RENDER_WEIGHT + 2 * USAGE_READ_WEIGHT,
      tokens: RATE_BURST - USAGE_RENDER_WEIGHT - 2 * USAGE_READ_WEIGHT,
      burst: RATE_BURST,
    });
    await expect(bucket(TENANT_A)).resolves.toMatchObject({
      tokens: RATE_BURST - USAGE_RENDER_WEIGHT - 2 * USAGE_READ_WEIGHT,
      updated_at: NOW.getTime(),
    });
  });

  it('a refused batch leaves the pacing bucket exactly as it was, with no partial draw', async () => {
    await db
      .prepare('INSERT INTO usage_rate (tenant_id, tokens, updated_at) VALUES (?, 20, ?)')
      .bind(TENANT_A, NOW.getTime())
      .run();
    const before = await bucket(TENANT_A);

    await expect(consumeRate(db, TENANT_A, ['render', 'read'], NOW)).resolves.toMatchObject({
      allowed: false,
      kind: 'render',
      weight: USAGE_RENDER_WEIGHT + USAGE_READ_WEIGHT,
      tokens: 20,
      retryAfterSeconds: USAGE_RENDER_WEIGHT + USAGE_READ_WEIGHT - 20,
    });
    await expect(bucket(TENANT_A)).resolves.toEqual(before);
  });

  it('a batch heavier than the whole bucket is refused and writes no bucket row', async () => {
    // Nineteen renders is 380, one over the 360 bucket (eighteen is exactly full).
    const count = Math.floor(RATE_BURST / USAGE_RENDER_WEIGHT) + 1;
    const batch = Array.from({ length: count }, () => 'render' as const);

    await expect(consumeRate(db, TENANT_A, batch, NOW)).resolves.toMatchObject({
      allowed: false,
      kind: 'render',
      weight: count * USAGE_RENDER_WEIGHT,
      tokens: RATE_BURST,
      burst: RATE_BURST,
    });
    await expect(bucket(TENANT_A)).resolves.toBeNull();
  });
});

describe('the approved caps', () => {
  // Every other test charges against USAGE_DAILY_CAP itself, so all of them stay green whatever
  // that constant becomes. These are the plan's numbers, pinned as literals: 10,000 reads and 500
  // renders a day (a render costs 20 reads, because the renderer is single-flight on one host).
  it('refuses nothing until 10,000 reads, and 500 renders cost the same', () => {
    expect(USAGE_DAILY_CAP).toBe(10_000);
    expect(USAGE_RENDER_WEIGHT).toBe(20);
    expect(USAGE_RENDER_WEIGHT * 500).toBe(USAGE_DAILY_CAP);
  });

  // Issue #7's numbers, with the burst tripled by issue #363 (the refill is unchanged): a burst of 360
  // that refills at one per second is 60 reads a minute sustained and takes six minutes to refill from
  // empty, and a render's weight of 20 makes its burst eighteen.
  it('paces at 60 reads a minute with a burst of 360', () => {
    expect(RATE_BURST).toBe(360);
    expect(RATE_REFILL_PER_SECOND).toBe(1);
    expect(RATE_BURST / RATE_REFILL_PER_SECOND).toBe(360);
    expect(Math.floor(RATE_BURST / USAGE_RENDER_WEIGHT)).toBe(18);
  });
});

/**
 * Issue #7: the bucket that asks how fast a tenant may spend, not how much.
 *
 * Every case passes its own clock, because a module in this package reads no
 * time of its own; that is what makes "after one second" testable without
 * sleeping.
 */
describe('rate limits', () => {
  const T0 = new Date('2026-12-19T12:00:00.000Z');
  const atSeconds = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

  async function drain(kind: 'read' | 'render', times: number, at: Date): Promise<void> {
    for (let index = 0; index < times; index += 1) {
      await expect(consumeRate(db, TENANT_A, kind, at)).resolves.toMatchObject({ allowed: true });
    }
  }

  async function bucket(): Promise<{ tokens: number; updated_at: number } | null> {
    return db
      .prepare('SELECT tokens, updated_at FROM usage_rate WHERE tenant_id = ?')
      .bind(TENANT_A)
      .first<{ tokens: number; updated_at: number }>();
  }

  beforeEach(async () => {
    await dropSchema();
    await applySchema();
    await seedTenant(repository(), TENANT_A);
    await seedTenant(repository(), TENANT_B);
  });

  it('case 1: a charge under the burst is allowed and takes exactly its weight', async () => {
    await expect(consumeRate(db, TENANT_A, 'read', T0)).resolves.toMatchObject({
      allowed: true,
      kind: 'read',
      weight: 1,
      tokens: RATE_BURST - 1,
      burst: RATE_BURST,
    });
  });

  it('case 2: spending the burst refuses the next request, and the refusal moves nothing', async () => {
    await drain('read', RATE_BURST, T0);
    await expect(bucket()).resolves.toMatchObject({ tokens: 0, updated_at: T0.getTime() });

    await expect(consumeRate(db, TENANT_A, 'read', T0)).resolves.toMatchObject({
      allowed: false,
      weight: 1,
      tokens: 0,
      retryAfterSeconds: 1,
    });
    // A refusal is not a withdrawal: the balance and the instant are where they were.
    await expect(bucket()).resolves.toMatchObject({ tokens: 0, updated_at: T0.getTime() });
  });

  it('case 3: the refusal names the real wait, and waiting exactly that long admits the request', async () => {
    await drain('read', RATE_BURST, T0);
    const refused = await consumeRate(db, TENANT_A, 'read', T0);
    expect(refused.allowed).toBe(false);
    if (refused.allowed) throw new Error('unreachable: case 2 has already shown the bucket empty');

    await expect(consumeRate(db, TENANT_A, 'read', atSeconds(refused.retryAfterSeconds))).resolves.toMatchObject({
      allowed: true,
    });
  });

  it('case 4: a render is charged its own weight, so it bursts eighteen and then waits twenty seconds', async () => {
    await drain('render', Math.floor(RATE_BURST / USAGE_RENDER_WEIGHT), T0);
    await expect(consumeRate(db, TENANT_A, 'render', T0)).resolves.toMatchObject({
      allowed: false,
      weight: USAGE_RENDER_WEIGHT,
      retryAfterSeconds: USAGE_RENDER_WEIGHT / RATE_REFILL_PER_SECOND,
    });
  });

  it('case 5: two tenants draw on separate buckets', async () => {
    await drain('read', RATE_BURST, T0);
    await expect(consumeRate(db, TENANT_B, 'read', T0)).resolves.toMatchObject({
      allowed: true,
      tokens: RATE_BURST - 1,
    });
  });

  it('case 6: a clock that went backwards refills nothing and drains nothing', async () => {
    await consumeRate(db, TENANT_A, 'read', T0);
    // Six hundred seconds later the bucket is full again, so this charge leaves it at burst - 1.
    await consumeRate(db, TENANT_A, 'read', atSeconds(600));
    const before = await bucket();

    // The stored instant is now 600s ahead of this charge's clock, so the elapsed time is negative.
    // It must not refill, and must not turn into a charge against a negative balance: exactly one
    // token leaves, and the instant stays where the newer charge put it.
    const backwards = await consumeRate(db, TENANT_A, 'read', T0);
    expect(backwards.allowed).toBe(true);
    const afterwards = await bucket();
    expect(afterwards?.tokens).toBeCloseTo((before?.tokens ?? 0) - 1, 5);
    expect(afterwards?.updated_at).toBe(before?.updated_at);
  });

  it('case 7: the bucket never refills past its burst, however long it idles', async () => {
    await consumeRate(db, TENANT_A, 'read', T0);
    await expect(consumeRate(db, TENANT_A, 'read', atSeconds(100_000))).resolves.toMatchObject({
      allowed: true,
      tokens: RATE_BURST - 1,
      burst: RATE_BURST,
    });
  });

  it('case 8: pacing is its own row and never charges the daily counter', async () => {
    await drain('read', 5, T0);
    await expect(repository().getUsage(TENANT_A, T0)).resolves.toBe(0);
  });
});

/**
 * Issue #26: a donation doubles the daily cap and the pacing bucket for thirty
 * rolling days. The multiplier is single-sourced, so the cases pin the products
 * of the base constants rather than 20,000 or 720.
 */
describe('donation boost', () => {
  const NOW = new Date('2026-12-19T12:00:00.000Z');
  const DAY_MS = 24 * 60 * 60 * 1000;
  const THIRTY_DAYS_MS = BOOST_DURATION_DAYS * DAY_MS;
  // A literal instant, so the strict boundary is pinned independently of the code under test.
  const BOUNDARY_MS = Date.parse('2027-01-18T12:00:00.000Z');

  beforeEach(async () => {
    await dropSchema();
    await applySchema();
    await seedTenant(repository(), TENANT_A);
  });

  async function boostUntil(tenantId: string): Promise<number | null> {
    const row = await db
      .prepare('SELECT boost_until FROM tenants WHERE id = ?')
      .bind(tenantId)
      .first<{ boost_until: number | null }>();
    return row?.boost_until ?? null;
  }

  async function setBoost(tenantId: string, until: number | null): Promise<void> {
    await db.prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(until, tenantId).run();
  }

  it('the multiplier is 2 and the boosted numbers are derived from it', () => {
    expect(BOOST_MULTIPLIER).toBe(2);
    expect(BOOST_DURATION_DAYS).toBe(30);
    const boosted = effectiveLimits(NOW.getTime() + 1, NOW);
    expect(boosted.dailyCap).toBe(USAGE_DAILY_CAP * BOOST_MULTIPLIER);
    expect(boosted.rateBurst).toBe(RATE_BURST * BOOST_MULTIPLIER);
    // The one place the derived figure is pinned as a number: 720, never a second literal in code.
    expect(boosted.rateBurst).toBe(720);
    expect(boosted.rateRefillPerSecond).toBe(RATE_REFILL_PER_SECOND * BOOST_MULTIPLIER);
  });

  it('a tenant that was never boosted gets the base limits', () => {
    expect(effectiveLimits(null, NOW)).toEqual(BASE_LIMITS);
  });

  it('is boosted for exactly as long as the clock is before boost_until', () => {
    const boosted = effectiveLimits(BOUNDARY_MS, new Date(BOUNDARY_MS - 1));
    expect(boosted.dailyCap).toBe(BASE_LIMITS.dailyCap * BOOST_MULTIPLIER);
    expect(effectiveLimits(BOUNDARY_MS, new Date(BOUNDARY_MS - DAY_MS)).dailyCap).toBe(boosted.dailyCap);
  });

  it('the boundary is strict: at exactly boost_until the boost is over', () => {
    expect(new Date(BOUNDARY_MS).toISOString()).toBe('2027-01-18T12:00:00.000Z');
    expect(effectiveLimits(BOUNDARY_MS, new Date('2027-01-18T12:00:00.000Z'))).toEqual(BASE_LIMITS);
    expect(effectiveLimits(BOUNDARY_MS, new Date(BOUNDARY_MS + 1))).toEqual(BASE_LIMITS);
  });

  it('a boosted charge reaches exactly the doubled cap and the next one is refused in the daily_cap shape', async () => {
    const repo = repository();
    const limits = effectiveLimits(NOW.getTime() + DAY_MS, NOW);
    // One read short of the doubled cap, seeded directly rather than charged one at a time.
    await repo.incrementUsage(TENANT_A, limits.dailyCap - 1, NOW);

    await expect(consumeUsage(db, TENANT_A, 'read', NOW, limits)).resolves.toMatchObject({
      allowed: true,
      used: USAGE_DAILY_CAP * BOOST_MULTIPLIER,
      limit: USAGE_DAILY_CAP * BOOST_MULTIPLIER,
    });
    await expect(consumeUsage(db, TENANT_A, 'read', NOW, limits)).resolves.toMatchObject({
      allowed: false,
      kind: 'read',
      weight: 1,
      limit: USAGE_DAILY_CAP * BOOST_MULTIPLIER,
      resetAt: '2026-12-20T00:00:00.000Z',
    });
    await expect(repo.getUsage(TENANT_A, NOW)).resolves.toBe(USAGE_DAILY_CAP * BOOST_MULTIPLIER);
  });

  it('an unboosted tenant is still refused at the base cap, with the base limit in the refusal', async () => {
    await repository().incrementUsage(TENANT_A, USAGE_DAILY_CAP, NOW);
    await expect(consumeUsage(db, TENANT_A, 'read', NOW)).resolves.toMatchObject({
      allowed: false,
      limit: USAGE_DAILY_CAP,
    });
  });

  it('a boosted bucket holds the doubled burst', async () => {
    const limits = effectiveLimits(NOW.getTime() + DAY_MS, NOW);
    await expect(
      consumeRate(db, TENANT_A, 'read', NOW, limits.rateBurst, limits.rateRefillPerSecond),
    ).resolves.toMatchObject({
      allowed: true,
      tokens: RATE_BURST * BOOST_MULTIPLIER - 1,
      burst: RATE_BURST * BOOST_MULTIPLIER,
    });
  });

  it('recordBoost on a tenant with no boost sets now + 30 days', async () => {
    await expect(repository().recordBoost(TENANT_A, NOW)).resolves.toBe(NOW.getTime() + THIRTY_DAYS_MS);
    await expect(boostUntil(TENANT_A)).resolves.toBe(NOW.getTime() + THIRTY_DAYS_MS);
    expect((await repository().getTenant(TENANT_A))?.boostUntil).toBe(NOW.getTime() + THIRTY_DAYS_MS);
  });

  it('recordBoost on a live boost extends from its end, so time accumulates', async () => {
    const existing = NOW.getTime() + 10 * DAY_MS;
    await setBoost(TENANT_A, existing);
    await expect(repository().recordBoost(TENANT_A, NOW)).resolves.toBe(existing + THIRTY_DAYS_MS);
    await expect(boostUntil(TENANT_A)).resolves.toBe(existing + THIRTY_DAYS_MS);
  });

  it('recordBoost on an expired boost starts again from now', async () => {
    await setBoost(TENANT_A, NOW.getTime() - DAY_MS);
    await expect(repository().recordBoost(TENANT_A, NOW)).resolves.toBe(NOW.getTime() + THIRTY_DAYS_MS);
  });

  it('recordBoost for an unknown tenant fails loudly instead of recording nothing', async () => {
    await expect(repository().recordBoost('nobody', NOW)).rejects.toThrow();
  });

  it('migration 0003 refuses a second application', async () => {
    await expect(
      db.batch(migrationStatements(boostMigrationSql).map((statement) => db.prepare(statement))),
    ).rejects.toThrow();
  });
});

describe('usageToday', () => {
  const NOW = new Date('2026-12-19T12:00:00.000Z');

  beforeEach(async () => {
    await dropSchema();
    await applySchema();
    await seedTenant(repository(), TENANT_A);
    await seedTenant(repository(), TENANT_B);
  });

  async function rows(tenantId: string): Promise<{ day: string; weight: number }[]> {
    const result = await db
      .prepare('SELECT day, weight FROM usage_daily WHERE tenant_id = ? ORDER BY day')
      .bind(tenantId)
      .all<{ day: string; weight: number }>();
    return result.results;
  }

  it('returns the read row and the render row of the same day apart, not added', async () => {
    const repo = repository();
    await repo.incrementUsage(TENANT_A, USAGE_READ_WEIGHT, NOW, 'read');
    await repo.incrementUsage(TENANT_A, USAGE_RENDER_WEIGHT * 2, NOW, 'render');
    await expect(usageToday(db, TENANT_A, NOW)).resolves.toEqual({
      readCalls: 1,
      renderUnits: USAGE_RENDER_WEIGHT * 2,
    });
  });

  it('reads a day with only renders, or only reads, as 0 for the other kind', async () => {
    const repo = repository();
    await repo.incrementUsage(TENANT_A, USAGE_RENDER_WEIGHT, NOW, 'render');
    await repo.incrementUsage(TENANT_B, 4, NOW, 'read');
    await expect(usageToday(db, TENANT_A, NOW)).resolves.toEqual({ readCalls: 0, renderUnits: USAGE_RENDER_WEIGHT });
    await expect(usageToday(db, TENANT_B, NOW)).resolves.toEqual({ readCalls: 4, renderUnits: 0 });
  });

  it('ignores a row from another day and another tenant', async () => {
    const repo = repository();
    await repo.incrementUsage(TENANT_A, 5, NOW, 'read');
    await repo.incrementUsage(TENANT_A, 900, new Date('2026-12-18T23:59:59.000Z'), 'read');
    await repo.incrementUsage(TENANT_A, 900, new Date('2026-12-18T23:59:59.000Z'), 'render');
    await repo.incrementUsage(TENANT_B, 400, NOW, 'read');
    await expect(usageToday(db, TENANT_A, NOW)).resolves.toEqual({ readCalls: 5, renderUnits: 0 });
  });

  it('returns 0 when the tenant has no rows', async () => {
    await expect(usageToday(db, TENANT_A, NOW)).resolves.toEqual({ readCalls: 0, renderUnits: 0 });
  });

  it('reads the day through the same offset the counters are written with', async () => {
    const repo = repository();
    const late = new Date('2026-12-19T23:30:00.000Z');
    await repo.incrementUsage(TENANT_A, 3, late, 'read');
    // At +60 minutes the instant is already the next day, so today's counter is a different row.
    await expect(usageToday(db, TENANT_A, late, 60)).resolves.toEqual({ readCalls: 0, renderUnits: 0 });
    await expect(usageToday(db, TENANT_A, late, 0)).resolves.toEqual({ readCalls: 3, renderUnits: 0 });
  });

  it('is a read: it inserts, increments and charges nothing', async () => {
    await repository().incrementUsage(TENANT_A, 11, NOW, 'read');
    const before = await rows(TENANT_A);
    await usageToday(db, TENANT_A, NOW);
    await usageToday(db, TENANT_B, NOW);
    await expect(rows(TENANT_A)).resolves.toEqual(before);
    await expect(rows(TENANT_B)).resolves.toEqual([]);
  });
});
