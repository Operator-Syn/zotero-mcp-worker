import { env } from 'cloudflare:test';
import { AccountsRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0004 from '../migrations/0004_accounts.sql?raw';
import migration0007 from '../migrations/0007_audit_events.sql?raw';
import migration0008 from '../migrations/0008_donations.sql?raw';
import migration0009 from '../migrations/0009_connect_sessions.sql?raw';
import migration0012 from '../migrations/0012_audit_credential_rotated.sql?raw';
import migration0017 from '../migrations/0017_audit_suspension.sql?raw';
import migration0028 from '../migrations/0028_account_deletion.sql?raw';
import migration0029 from '../migrations/0029_account_deletion_purge_claim.sql?raw';

/**
 * The sign-in accessor against the real schema. 0001 is applied first because
 * it creates the table; 0004 is the append-only migration that adds the email
 * and the last sign-in stamp. D1 storage persists across tests in this runtime,
 * so each case starts from an empty database.
 */

const db = env.DB;
const GOOGLE = 'https://accounts.google.com';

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
    db.prepare('DROP TABLE IF EXISTS connect_states'),
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS connect_sessions'),
    db.prepare('DROP TABLE IF EXISTS audit_events'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
}

async function applySchema(): Promise<void> {
  await db.batch(statements(migration0001).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0004).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0007).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0008).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0012).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0017).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0009).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0028).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0029).map((statement) => db.prepare(statement)));
}

function repository(): AccountsRepository {
  return new AccountsRepository(db);
}

describe('accounts repository', () => {
  beforeEach(async () => {
    await dropSchema();
    await applySchema();
  });

  it('case 1: a sign-in creates the account, and a later email change keeps its id', async () => {
    const repo = repository();
    const first = await repo.upsertAccount({
      authIssuer: GOOGLE,
      authSubject: 'google-subject',
      email: 'old@example.com',
      now: '2026-12-20T00:00:00.000Z',
    });

    expect(first).toMatchObject({
      authIssuer: GOOGLE,
      authSubject: 'google-subject',
      email: 'old@example.com',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    });

    const second = await repo.upsertAccount({
      authIssuer: GOOGLE,
      authSubject: 'google-subject',
      email: 'new@example.com',
      now: '2026-12-21T00:00:00.000Z',
    });

    expect(second.id).toBe(first.id);
    expect(second.email).toBe('new@example.com');
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBe('2026-12-21T00:00:00.000Z');
  });

  it('case 2: two subjects that share an email are two accounts', async () => {
    const repo = repository();
    const first = await repo.upsertAccount({
      authIssuer: GOOGLE,
      authSubject: 'subject-a',
      email: 'shared@example.com',
    });
    const second = await repo.upsertAccount({
      authIssuer: GOOGLE,
      authSubject: 'subject-b',
      email: 'shared@example.com',
    });

    expect(second.id).not.toBe(first.id);
    const count = await db.prepare('SELECT COUNT(*) AS count FROM accounts').first<{ count: number }>();
    expect(count?.count).toBe(2);
  });
});
