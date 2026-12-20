import { env } from 'cloudflare:test';
import { AdmissionRepository, TenantsRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0004 from '../migrations/0004_accounts.sql?raw';
import migration0013 from '../migrations/0013_admissions.sql?raw';

/**
 * The beta allow-list over the real schema (issue #30).
 *
 * Admission is not a term and not a payment: a row never expires, and nothing
 * here grants one. These cases pin the two decisions the migration makes — the
 * backfill admits every tenant that already exists, and a second admission
 * keeps the first — plus the repository's triple of prepared statements. D1
 * storage persists between tests in this runtime, so each case starts from an
 * empty database and applies the migrations itself.
 */

const db = env.DB;
const BACKFILL_AT = 1_767_225_600_000;

function statements(sql: string): string[] {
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
    db.prepare('DROP TABLE IF EXISTS tenant_admissions'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
}

/** `0001` and `0004`, without `0013`: the database as it was before admission. */
async function preAdmissionSchema(): Promise<void> {
  await dropSchema();
  for (const migration of [migration0001, migration0003, migration0004]) {
    await db.batch(statements(migration).map((statement) => db.prepare(statement)));
  }
}

/** The full schema of this slice. */
async function admittedSchema(): Promise<void> {
  await preAdmissionSchema();
  await db.batch(statements(migration0013).map((statement) => db.prepare(statement)));
}

async function tenant(id: string, subject: string): Promise<string> {
  const repository = new TenantsRepository(db);
  const account = await repository.createAccount({ authIssuer: 'https://accounts.google.com', authSubject: subject });
  return (await repository.createTenant({ id, accountId: account.id })).id;
}

describe('admissions', () => {
  beforeEach(dropSchema);

  it('7: the migration admits every tenant that already exists, at the fixed instant', async () => {
    // The state the migration meets in production: tenants created before the
    // gate existed, including the operator's own.
    await preAdmissionSchema();
    const first = await tenant('acct_1', 'operator');
    const second = await tenant('acct_2', 'early-user');

    await db.batch(statements(migration0013).map((statement) => db.prepare(statement)));

    const repository = new AdmissionRepository(db);
    await expect(repository.admitted(first)).resolves.toEqual({
      tenantId: 'acct_1',
      admittedAt: BACKFILL_AT,
      admittedBy: 'backfill',
      note: 'tenant that existed before admission',
    });
    await expect(repository.isAdmitted(second)).resolves.toBe(true);
  });

  it('a tenant created after the migration is not admitted, and admission is one row', async () => {
    await admittedSchema();
    const id = await tenant('acct_3', 'newcomer');
    const repository = new AdmissionRepository(db);

    await expect(repository.isAdmitted(id)).resolves.toBe(false);
    await expect(repository.admitted(id)).resolves.toBeNull();

    await repository.admit({ tenantId: id, at: 1_000, by: 'ops' });
    await expect(repository.isAdmitted(id)).resolves.toBe(true);
    await expect(repository.admitted(id)).resolves.toEqual({
      tenantId: id,
      admittedAt: 1_000,
      admittedBy: 'ops',
      note: null,
    });
  });

  it('5: admitting twice is one row and the first decision stands', async () => {
    await admittedSchema();
    const id = await tenant('acct_4', 'twice');
    const repository = new AdmissionRepository(db);

    await repository.admit({ tenantId: id, at: 1_000, by: 'first-ops', note: 'invited by hand' });
    // The second run must not become a second decision, and must not rewrite the
    // operator, the instant or the note of the first.
    await repository.admit({ tenantId: id, at: 9_999, by: 'second-ops', note: 'overwritten?' });

    const rows = await db
      .prepare('SELECT COUNT(*) AS count FROM tenant_admissions WHERE tenant_id = ?')
      .bind(id)
      .first<{ count: number }>();
    expect(rows?.count).toBe(1);
    await expect(repository.admitted(id)).resolves.toEqual({
      tenantId: id,
      admittedAt: 1_000,
      admittedBy: 'first-ops',
      note: 'invited by hand',
    });
  });

  it('admits an id before its tenant row exists, because admission precedes first connect', async () => {
    // `admit.mjs` derives `acct_<account id>` for a person who has signed in but
    // not connected yet; the allow-list must accept that id, and the row lands
    // before `ensureTenant` creates the tenant.
    await admittedSchema();
    const repository = new AdmissionRepository(db);

    await repository.admit({ tenantId: 'acct_77', at: 1_000, by: 'ops' });

    await expect(repository.isAdmitted('acct_77')).resolves.toBe(true);
    await repository.admit({ tenantId: 'acct_77', at: 2_000, by: 'other' });
    await expect(repository.admitted('acct_77')).resolves.toMatchObject({ admittedAt: 1_000, admittedBy: 'ops' });
  });

  it('binds values: a hostile tenant id matches nothing and admits nobody else', async () => {
    await admittedSchema();
    const repository = new AdmissionRepository(db);
    await repository.admit({ tenantId: "tenant-a' OR '1'='1", at: 1_000, by: 'ops' });

    await expect(repository.isAdmitted("tenant-a' OR '1'='1")).resolves.toBe(true);
    await expect(repository.isAdmitted('tenant-a')).resolves.toBe(false);
    const rows = await db.prepare('SELECT COUNT(*) AS count FROM tenant_admissions').first<{ count: number }>();
    expect(rows?.count).toBe(1);
  });
});
