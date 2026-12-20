import { env } from 'cloudflare:test';
import {
  DECRYPT_FAILURE,
  decryptKey,
  encryptKey,
  type MasterKeyring,
  SQL,
  TenantsRepository,
  usageDay,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migrationSql from '../migrations/0001_tenants.sql?raw';
import boostMigrationSql from '../migrations/0003_tenant_boost.sql?raw';

/**
 * Slice m1-schema: the D1 migration plus the repository for accounts, tenants,
 * encrypted credentials and usage counters. One test per brief case, named
 * after the case number. The migration is applied by hand here (rather than by
 * a setup hook) so the first case can prove that a second application is
 * refused. D1 storage is NOT rolled back between tests in this runtime (proven
 * by the throwaway probe), so `beforeEach` drops the tables and every test
 * starts from an empty database.
 */

const db = env.DB;
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const CREATED_AT = '2026-12-19T00:00:00.000Z';

const keyring: MasterKeyring = {
  1: Uint8Array.from({ length: 32 }, (_, index) => index + 1),
};

/** The migration statements, comments removed, in file order. */
function migrationStatements(sql: string = migrationSql): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** D1 survives across tests in this runtime, so each test starts from no schema. */
async function dropSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
}

async function applySchema(): Promise<void> {
  await db.batch(
    [...migrationStatements(), ...migrationStatements(boostMigrationSql)].map((statement) => db.prepare(statement)),
  );
}

function repository(): TenantsRepository {
  return new TenantsRepository(db);
}

async function seedAccountAndTenant(repo: TenantsRepository): Promise<{ accountId: number }> {
  const account = await repo.createAccount({
    authIssuer: 'https://auth.example',
    authSubject: 'subject-a',
    createdAt: CREATED_AT,
  });
  await repo.createTenant({ id: TENANT_A, accountId: account.id, createdAt: CREATED_AT });
  return { accountId: account.id };
}

async function seedEncryptedCredential(repo: TenantsRepository, tenantId: string): Promise<void> {
  const encrypted = await encryptKey({
    plaintext: 'ZOTERO_KEY_FOR_TENANT_A',
    tenantId,
    keyVersion: 1,
    masterKeys: keyring,
  });
  await repo.createCredential({
    tenantId,
    zoteroUserId: '100',
    ciphertext: encrypted.ciphertext,
    iv: encrypted.iv,
    keyVersion: encrypted.keyVersion,
    createdAt: CREATED_AT,
  });
}

describe('tenants schema and repository', () => {
  beforeEach(dropSchema);

  it('case 1: the migration applies to an empty database and a second application is refused', async () => {
    await expect(applySchema()).resolves.toBeUndefined();

    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>();
    expect(tables.results.map((row) => row.name)).toEqual(
      expect.arrayContaining(['accounts', 'tenants', 'zotero_credentials', 'usage_daily']),
    );

    // No IF NOT EXISTS: a second application must fail loudly rather than
    // silently double anything.
    await expect(applySchema()).rejects.toThrow();
  });

  it('case 2: account, tenant, credential and usage rows round-trip', async () => {
    await applySchema();
    const repo = repository();
    const { accountId } = await seedAccountAndTenant(repo);

    await expect(repo.findAccountByAuth('https://auth.example', 'subject-a')).resolves.toMatchObject({
      id: accountId,
      authIssuer: 'https://auth.example',
      authSubject: 'subject-a',
      createdAt: CREATED_AT,
    });
    await expect(repo.findAccountByAuth('https://auth.example', 'nobody')).resolves.toBeNull();

    await expect(repo.getTenant(TENANT_A)).resolves.toMatchObject({
      id: TENANT_A,
      accountId,
      status: 'active',
      writesOptIn: false,
      createdAt: CREATED_AT,
    });
    await expect(repo.getTenant('missing')).resolves.toBeNull();

    await seedEncryptedCredential(repo, TENANT_A);
    const credential = await repo.getCredential(TENANT_A);
    expect(credential).toMatchObject({
      tenantId: TENANT_A,
      zoteroUserId: '100',
      keyVersion: 1,
      lastValidatedAt: null,
      revokedAt: null,
      createdAt: CREATED_AT,
    });
    expect(credential?.ciphertext.length).toBeGreaterThan(0);
    expect(credential?.iv.length).toBeGreaterThan(0);

    const now = new Date('2026-12-19T12:00:00.000Z');
    await expect(repo.incrementUsage(TENANT_A, 3, now)).resolves.toBe(3);
    await expect(repo.getUsage(TENANT_A, now)).resolves.toBe(3);
    await expect(repo.getUsage(TENANT_A, new Date('2026-12-20T12:00:00.000Z'))).resolves.toBe(0);

    // A hostile-looking tenant id is data, never SQL.
    const hostile = "t'); DROP TABLE tenants;--";
    const tenant = await repo.createTenant({ id: hostile, accountId, createdAt: CREATED_AT });
    await expect(repo.getTenant(hostile)).resolves.toEqual(tenant);
    await expect(repo.getTenant(TENANT_A)).resolves.not.toBeNull();
  });

  it('case 3: a credential cannot reference a tenant that does not exist', async () => {
    await applySchema();
    const repo = repository();
    const encrypted = await encryptKey({
      plaintext: 'ZOTERO_KEY_ORPHAN',
      tenantId: TENANT_A,
      keyVersion: 1,
      masterKeys: keyring,
    });

    await expect(
      repo.createCredential({
        tenantId: TENANT_A,
        zoteroUserId: '100',
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        keyVersion: encrypted.keyVersion,
        createdAt: CREATED_AT,
      }),
    ).rejects.toThrow();
    await expect(repo.getCredential(TENANT_A)).resolves.toBeNull();
  });

  it('case 4: a credential written for tenant A does not decrypt under tenant B', async () => {
    await applySchema();
    const repo = repository();
    const { accountId } = await seedAccountAndTenant(repo);
    await repo.createTenant({ id: TENANT_B, accountId, createdAt: CREATED_AT });
    await seedEncryptedCredential(repo, TENANT_A);

    const rowA = await repo.getCredential(TENANT_A);
    expect(rowA).not.toBeNull();
    if (rowA === null) throw new Error('unreachable');

    await expect(
      decryptKey({
        ciphertext: rowA.ciphertext,
        iv: rowA.iv,
        tenantId: TENANT_A,
        keyVersion: rowA.keyVersion,
        masterKeys: keyring,
      }),
    ).resolves.toEqual({ ok: true, plaintext: 'ZOTERO_KEY_FOR_TENANT_A' });

    // Same row's sealed fields, tenant B's id: the AAD no longer matches.
    await expect(
      decryptKey({
        ciphertext: rowA.ciphertext,
        iv: rowA.iv,
        tenantId: TENANT_B,
        keyVersion: rowA.keyVersion,
        masterKeys: keyring,
      }),
    ).resolves.toEqual({ ok: false, error: DECRYPT_FAILURE });

    // The repository cannot be told to open the row as another tenant: the
    // tenant id it returns is the row's own column, not a caller argument.
    const rowB = await repo.getCredential(TENANT_B);
    expect(rowB).toBeNull();
  });

  it('case 5: a suspended tenant is readable and reported as suspended', async () => {
    await applySchema();
    const repo = repository();
    const { accountId } = await seedAccountAndTenant(repo);
    await repo.createTenant({
      id: 'tenant-suspended',
      accountId,
      status: 'suspended',
      writesOptIn: true,
      createdAt: CREATED_AT,
    });

    await expect(repo.getTenant('tenant-suspended')).resolves.toMatchObject({
      status: 'suspended',
      writesOptIn: true,
    });

    // The term-lapse state from the milestone's success criteria is a schema
    // value now, so degrading a tenant to it later is an UPDATE, not a
    // SQLite table rebuild.
    await repo.createTenant({
      id: 'tenant-read-only',
      accountId,
      status: 'read_only',
      createdAt: CREATED_AT,
    });
    await expect(repo.getTenant('tenant-read-only')).resolves.toMatchObject({
      status: 'read_only',
    });
  });

  it('case 6: a revoked credential is reported as revoked', async () => {
    await applySchema();
    const repo = repository();
    await seedAccountAndTenant(repo);
    await seedEncryptedCredential(repo, TENANT_A);

    const revokedAt = '2026-12-19T10:00:00.000Z';
    await expect(repo.revokeCredential(TENANT_A, revokedAt)).resolves.toBe(true);
    // A second revoke changes nothing and says so.
    await expect(repo.revokeCredential(TENANT_A, '2026-12-19T11:00:00.000Z')).resolves.toBe(false);

    await expect(repo.getCredential(TENANT_A)).resolves.toMatchObject({ revokedAt });
    await expect(repo.getActiveCredential(TENANT_A)).resolves.toBeNull();
  });

  it('case 7: a usage counter increments and concurrent increments are not lost', async () => {
    await applySchema();
    const repo = repository();
    await seedAccountAndTenant(repo);

    const day = new Date('2026-12-19T23:30:00.000Z');
    await expect(repo.incrementUsage(TENANT_A, 1, day)).resolves.toBe(1);

    const results = await Promise.all([repo.incrementUsage(TENANT_A, 2, day), repo.incrementUsage(TENANT_A, 3, day)]);
    expect(results.sort((left, right) => left - right)).toEqual([3, 6]);
    await expect(repo.getUsage(TENANT_A, day)).resolves.toBe(6);

    // The next day is a separate bucket.
    const nextDay = new Date('2026-12-20T00:00:01.000Z');
    await expect(repo.getUsage(TENANT_A, nextDay)).resolves.toBe(0);

    // One configured boundary: UTC today, formatted as a sortable date.
    expect(usageDay(new Date('2026-12-19T23:59:59.999Z'))).toBe('2026-12-19');
    expect(usageDay(new Date('2026-12-20T00:00:00.000Z'))).toBe('2026-12-20');
  });

  it('case 8: every SQL statement in the module is parameterised and interpolates nothing', () => {
    const statements = Object.entries(SQL);
    expect(statements.length).toBeGreaterThan(0);

    for (const [name, statement] of statements) {
      expect(typeof statement, name).toBe('string');
      expect(statement, name).not.toContain('${');
      expect(statement, name).toMatch(/\?/);
      // Values may only enter through `?` placeholders.
      expect(statement, name).not.toMatch(/\b(VALUES|WHERE|SET)\b[^?]*'/i);
    }
  });
});
