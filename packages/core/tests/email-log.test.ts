import { env } from 'cloudflare:test';
import { EMAIL_LOG_SQL, EmailLogRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0021 from '../migrations/0021_email_log.sql?raw';

/**
 * Issue #134: the send log. The migration is applied as written, so the unique
 * index these tests lean on is the one the deployment gets. D1 survives across
 * tests here, so every test starts from no table.
 */

const db = env.DB;
const repo = new EmailLogRepository(db);
const NOW = 1_700_000_000_000;
const KEY = '3f2b8c1e-9a4d-4e7b-8c21-5d6e7f809a1b';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function claimInput(overrides: Partial<Parameters<EmailLogRepository['claim']>[0]> = {}) {
  return {
    tenantId: 'tenant-a',
    template: 'welcome',
    idempotencyKey: KEY,
    recipient: 'person@example.com',
    at: NOW,
    ...overrides,
  };
}

beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS email_log').run();
  await db.batch(statements(migration0021).map((sql) => db.prepare(sql)));
});

describe('EmailLogRepository.claim', () => {
  it('returns a pending row for the first claim and null for the second of the same key', async () => {
    const first = await repo.claim(claimInput());
    expect(first).not.toBeNull();
    expect(first).toMatchObject({
      tenantId: 'tenant-a',
      template: 'welcome',
      idempotencyKey: KEY,
      recipient: 'person@example.com',
      status: 'pending',
      providerMessageId: null,
      error: null,
      createdAt: NOW,
      settledAt: null,
    });

    expect(await repo.claim(claimInput({ at: NOW + 1000 }))).toBeNull();
    const rows = await db.prepare('SELECT COUNT(*) AS n FROM email_log').first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it('treats the same key under another tenant as a different claim', async () => {
    expect(await repo.claim(claimInput({ tenantId: 'tenant-a' }))).not.toBeNull();
    expect(await repo.claim(claimInput({ tenantId: 'tenant-b' }))).not.toBeNull();
    expect(await repo.claim(claimInput({ tenantId: 'tenant-a' }))).toBeNull();
    expect((await repo.byKey('tenant-b', 'welcome', KEY))?.tenantId).toBe('tenant-b');
  });

  it('treats the same key under another template as a different claim', async () => {
    expect(await repo.claim(claimInput())).not.toBeNull();
    expect(await repo.claim(claimInput({ template: 'receipt' }))).not.toBeNull();
  });

  it('lets exactly one of several concurrent claims win', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => repo.claim(claimInput())));
    expect(results.filter((row) => row !== null)).toHaveLength(1);
  });

  it('uses ON CONFLICT DO NOTHING, not a read before the write', () => {
    expect(EMAIL_LOG_SQL.claim).toContain('ON CONFLICT (tenant_id, template, idempotency_key) DO NOTHING');
    expect(EMAIL_LOG_SQL.claim).not.toMatch(/SELECT/i);
  });
});

describe('EmailLogRepository.settle', () => {
  it('marks a pending row sent with the provider id, and only once', async () => {
    const claimed = await repo.claim(claimInput());
    const id = claimed?.id as number;

    const sent = await repo.settle(id, { status: 'sent', providerMessageId: '1152921512345678', at: NOW + 5 });
    expect(sent).toMatchObject({
      status: 'sent',
      providerMessageId: '1152921512345678',
      error: null,
      settledAt: NOW + 5,
    });

    // A second settle, even to the other outcome, changes nothing.
    expect(await repo.settle(id, { status: 'failed', error: 'late', at: NOW + 9 })).toBeNull();
    expect(await repo.byKey('tenant-a', 'welcome', KEY)).toMatchObject({
      status: 'sent',
      providerMessageId: '1152921512345678',
      error: null,
      settledAt: NOW + 5,
    });
  });

  it('records the error on a failed attempt and keeps the row', async () => {
    const claimed = await repo.claim(claimInput());
    const failed = await repo.settle(claimed?.id as number, {
      status: 'failed',
      error: 'unavailable: HTTP 500',
      at: NOW + 7,
    });
    expect(failed).toMatchObject({
      status: 'failed',
      providerMessageId: null,
      error: 'unavailable: HTTP 500',
      settledAt: NOW + 7,
    });
    // Attempted and failed is a row; never attempted is no row.
    expect(await repo.byKey('tenant-a', 'welcome', KEY)).not.toBeNull();
    expect(await repo.byKey('tenant-a', 'welcome', 'never-tried')).toBeNull();
    // The key stays spent: a failed attempt does not reopen the claim.
    expect(await repo.claim(claimInput())).toBeNull();
  });

  it('refuses an unknown id', async () => {
    expect(await repo.settle(9999, { status: 'sent', at: NOW })).toBeNull();
  });

  it('refuses a status outside the vocabulary at the database', async () => {
    await repo.claim(claimInput());
    await expect(db.prepare("UPDATE email_log SET status = 'delivered'").run()).rejects.toThrow();
  });
});

describe('what a row can hold', () => {
  it('has no column that could hold a subject, a body or a secret', async () => {
    const columns = await db.prepare('PRAGMA table_info(email_log)').all<{ name: string }>();
    expect(columns.results.map((column) => column.name).sort()).toEqual(
      [
        'created_at',
        'error',
        'id',
        'idempotency_key',
        'provider_message_id',
        'recipient',
        'settled_at',
        'status',
        'template',
        'tenant_id',
      ].sort(),
    );
  });

  it('returns a row whose keys are exactly the identifiers and the outcome', async () => {
    const row = await repo.claim(claimInput());
    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        'createdAt',
        'error',
        'id',
        'idempotencyKey',
        'providerMessageId',
        'recipient',
        'settledAt',
        'status',
        'template',
        'tenantId',
      ].sort(),
    );
  });
});
