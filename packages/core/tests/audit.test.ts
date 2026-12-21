import { env } from 'cloudflare:test';
import {
  AUDIT_ACTIONS,
  AUDIT_FIELDS,
  AUDIT_SQL,
  type AuditAction,
  type AuditField,
  AuditRepository,
  type TenantStatus,
  TenantsRepository,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migrationSql from '../migrations/0001_tenants.sql?raw';
import boostMigrationSql from '../migrations/0003_tenant_boost.sql?raw';
import auditMigration0007Sql from '../migrations/0007_audit_events.sql?raw';
import auditMigrationSql from '../migrations/0008_donations.sql?raw';
import auditMigration0012Sql from '../migrations/0012_audit_credential_rotated.sql?raw';
import auditMigration0017Sql from '../migrations/0017_audit_suspension.sql?raw';

/**
 * Issue #25: the audit of tenant-level actions. The vocabulary is enumerated in
 * the schema's CHECK constraints and in `AUDIT_ACTIONS`; the first test is what
 * stops the two from drifting. D1 survives across tests in this runtime, so
 * every test starts from no schema.
 */

const db = env.DB;
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const FIELD_BY_ACTION: Record<AuditAction, AuditField> = {
  connect: 'credential',
  credential_rotated: 'credential',
  disconnect: 'credential',
  donation_received: 'donation',
  donation_refunded: 'donation',
  suspended: 'status',
  resumed: 'status',
};

function migrationStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** The quoted members of `<column> TEXT NOT NULL CHECK (<column> IN (...))` in the newest migration that rebuilds audit_events. */
function checkList(column: string): string[] {
  const match = new RegExp(`${column} TEXT NOT NULL CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(
    auditMigration0017Sql,
  );
  if (match?.[1] === undefined) throw new Error(`no CHECK list for ${column} in 0017_audit_suspension.sql`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1] as string);
}

async function applySchema(): Promise<void> {
  const statements = [
    ...migrationStatements(migrationSql),
    ...migrationStatements(boostMigrationSql),
    ...migrationStatements(auditMigration0007Sql),
    ...migrationStatements(auditMigrationSql),
    ...migrationStatements(auditMigration0012Sql),
    ...migrationStatements(auditMigration0017Sql),
  ];
  await db.batch(statements.map((statement) => db.prepare(statement)));
}

async function dropSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS audit_events'),
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
}

async function seedTenant(tenantId: string): Promise<void> {
  const repo = new TenantsRepository(db);
  const account = await repo.createAccount({ authIssuer: 'https://auth.example', authSubject: `subject-${tenantId}` });
  await repo.createTenant({ id: tenantId, accountId: account.id });
}

beforeEach(async () => {
  await dropSchema();
  await applySchema();
  await seedTenant(TENANT_A);
  await seedTenant(TENANT_B);
});

describe('audit vocabulary', () => {
  it('pins the SQL CHECK lists and the TypeScript vocabulary to each other', () => {
    expect(new Set(checkList('action'))).toEqual(new Set(AUDIT_ACTIONS));
    expect(checkList('action')).toHaveLength(AUDIT_ACTIONS.length);
    expect(new Set(checkList('field'))).toEqual(new Set(AUDIT_FIELDS));
    expect(checkList('field')).toHaveLength(AUDIT_FIELDS.length);
  });

  it('refuses an action outside the vocabulary at the database', async () => {
    const insert = db
      .prepare(AUDIT_SQL.insertAuditEvent)
      .bind(TENANT_A, 'account', '1', 'library_read', 'credential', null, null, 1);
    await expect(insert.run()).rejects.toThrow();
    await expect(new AuditRepository(db).listForTenant(TENANT_A)).resolves.toEqual([]);
  });

  it('refuses a field outside the vocabulary and an account actor with no id', async () => {
    await expect(
      db.prepare(AUDIT_SQL.insertAuditEvent).bind(TENANT_A, 'account', '1', 'connect', 'items', null, null, 1).run(),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(AUDIT_SQL.insertAuditEvent)
        .bind(TENANT_A, 'account', null, 'connect', 'credential', null, null, 1)
        .run(),
    ).rejects.toThrow();
  });
});

describe('audit repository', () => {
  it('answers the id of the row it inserted, one fresh id per event (#247)', async () => {
    const repo = new AuditRepository(db);
    const event = {
      tenantId: TENANT_A,
      actorKind: 'account' as const,
      actorId: '1',
      action: 'connect' as const,
      field: 'credential' as const,
      at: 1,
    };
    const first = await repo.record(event);
    const second = await repo.record(event);
    expect(Number.isInteger(first)).toBe(true);
    expect(second).toBeGreaterThan(first);
    const stored = await db.prepare('SELECT id FROM audit_events ORDER BY id').all<{ id: number }>();
    expect(stored.results.map((row) => row.id)).toEqual([first, second]);
  });

  it.each([...AUDIT_ACTIONS])('round-trips %s with its actor and instant', async (action: AuditAction) => {
    const repo = new AuditRepository(db);
    await repo.record({
      tenantId: TENANT_A,
      actorKind: 'operator',
      actorId: 'op-1',
      action,
      field: FIELD_BY_ACTION[action],
      at: 1_700_000_000_123,
    });
    await expect(repo.listForTenant(TENANT_A)).resolves.toEqual([
      {
        tenantId: TENANT_A,
        actorKind: 'operator',
        actorId: 'op-1',
        action,
        field: FIELD_BY_ACTION[action],
        eventId: null,
        amount: null,
        at: 1_700_000_000_123,
      },
    ]);
  });

  /**
   * Issue #149: the status change and the row that says an operator made it are
   * one fact, so they travel in one batch -- the shape `scripts/tenant-status.mjs`
   * writes in production, where a changed status with no row (or a row with no
   * change) cannot be committed.
   */
  it('makes a suspension and its audit row one fact, and a resume the other', async () => {
    const repo = new AuditRepository(db);
    const tenants = new TenantsRepository(db);
    const moveStatus = (status: TenantStatus, action: 'suspended' | 'resumed', at: number) =>
      db.batch([
        db.prepare('UPDATE tenants SET status = ? WHERE id = ?').bind(status, TENANT_A),
        db.prepare(AUDIT_SQL.insertAuditEvent).bind(TENANT_A, 'operator', 'op-1', action, 'status', null, null, at),
      ]);

    await moveStatus('suspended', 'suspended', 1_700_000_000_456);
    await expect(tenants.getTenant(TENANT_A)).resolves.toMatchObject({ status: 'suspended' });
    await expect(repo.listForTenant(TENANT_A)).resolves.toEqual([
      {
        tenantId: TENANT_A,
        actorKind: 'operator',
        actorId: 'op-1',
        action: 'suspended',
        field: 'status',
        eventId: null,
        amount: null,
        at: 1_700_000_000_456,
      },
    ]);

    await moveStatus('active', 'resumed', 1_700_000_000_789);
    await expect(tenants.getTenant(TENANT_A)).resolves.toMatchObject({ status: 'active' });
    const events = await repo.listForTenant(TENANT_A);
    expect(events.map((event) => [event.action, event.field])).toEqual([
      ['suspended', 'status'],
      ['resumed', 'status'],
    ]);
  });

  it('keeps a null actor id for a system actor', async () => {
    const repo = new AuditRepository(db);
    await repo.record({
      tenantId: TENANT_A,
      actorKind: 'system',
      actorId: null,
      action: 'donation_received',
      field: 'donation',
      eventId: 'WH-EVENT-1',
      amount: '10.00',
      at: 5,
    });
    const [event] = await repo.listForTenant(TENANT_A);
    expect(event).toMatchObject({
      actorKind: 'system',
      actorId: null,
      eventId: 'WH-EVENT-1',
      amount: '10.00',
    });
  });

  it('lists one tenant only, ordered by instant then insertion', async () => {
    const repo = new AuditRepository(db);
    const base = { actorKind: 'account', actorId: '1', field: 'credential' } as const;
    await repo.record({ ...base, tenantId: TENANT_A, action: 'disconnect', at: 300 });
    await repo.record({ ...base, tenantId: TENANT_B, action: 'connect', at: 150 });
    await repo.record({ ...base, tenantId: TENANT_A, action: 'connect', at: 100 });
    await repo.record({ ...base, field: 'donation', tenantId: TENANT_A, action: 'donation_refunded', at: 100 });

    const events = await repo.listForTenant(TENANT_A);
    expect(events.map((event) => [event.action, event.at])).toEqual([
      ['connect', 100],
      ['donation_refunded', 100],
      ['disconnect', 300],
    ]);
    expect(events.every((event) => event.tenantId === TENANT_A)).toBe(true);
    await expect(repo.listForTenant(TENANT_B)).resolves.toHaveLength(1);
  });
});
