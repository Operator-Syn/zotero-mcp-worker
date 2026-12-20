import { env } from 'cloudflare:test';
import {
  consumeUsage,
  TenantsRepository,
  USAGE_DAILY_CAP,
  USAGE_RENDER_WEIGHT,
  usageDay,
  usageReset,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migrationSql from '../migrations/0001_tenants.sql?raw';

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

function migrationStatements(): string[] {
  return migrationSql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function dropSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
}

async function applySchema(): Promise<void> {
  await db.batch(migrationStatements().map((statement) => db.prepare(statement)));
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
    await expect(consumeUsage(db, TENANT_A, 'render', now)).resolves.toMatchObject({
      allowed: true,
      kind: 'render',
      used: USAGE_RENDER_WEIGHT,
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

  it('case 3: reads and renders are independent counters', async () => {
    const repo = repository();
    const now = new Date('2026-12-19T12:00:00.000Z');

    // Reads exhausted: a read is refused, a render still fits.
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP, now);
    await expect(consumeUsage(db, TENANT_A, 'read', now)).resolves.toMatchObject({ allowed: false });
    await expect(consumeUsage(db, TENANT_A, 'render', now)).resolves.toMatchObject({ allowed: true });

    // Render budget exhausted (500 renders * 20 read-equivalents): the reverse.
    await seedTenant(repo, TENANT_B);
    await repo.incrementUsage(TENANT_B, USAGE_DAILY_CAP, now, 'render');
    await expect(consumeUsage(db, TENANT_B, 'render', now)).resolves.toMatchObject({ allowed: false });
    await expect(consumeUsage(db, TENANT_B, 'read', now)).resolves.toMatchObject({ allowed: true });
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

describe('the approved caps', () => {
  // Every other test charges against USAGE_DAILY_CAP itself, so all of them stay green whatever
  // that constant becomes. These are the plan's numbers, pinned as literals: 10,000 reads and 500
  // renders a day (a render costs 20 reads, because the renderer is single-flight on one host).
  it('refuses nothing until 10,000 reads, and 500 renders cost the same', () => {
    expect(USAGE_DAILY_CAP).toBe(10_000);
    expect(USAGE_RENDER_WEIGHT).toBe(20);
    expect(USAGE_RENDER_WEIGHT * 500).toBe(USAGE_DAILY_CAP);
  });
});
