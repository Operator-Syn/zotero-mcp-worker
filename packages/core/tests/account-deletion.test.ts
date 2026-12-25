import { env } from 'cloudflare:test';
import {
  ACCOUNT_DELETION_CLAIM_LEASE_MS,
  ACCOUNT_DELETION_GRACE_DAYS,
  ACCOUNT_DELETION_GRACE_MS,
  AccountDeletionRepository,
  AccountsRepository,
  newAccountDeletionPlaceholder,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0002 from '../migrations/0002_tenant_tokens.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0004 from '../migrations/0004_accounts.sql?raw';
import migration0005 from '../migrations/0005_credential_permissions.sql?raw';
import migration0006 from '../migrations/0006_usage_rate.sql?raw';
import migration0007 from '../migrations/0007_audit_events.sql?raw';
import migration0008 from '../migrations/0008_donations.sql?raw';
import migration0009 from '../migrations/0009_connect_sessions.sql?raw';
import migration0010 from '../migrations/0010_access_tokens.sql?raw';
import migration0011Donation from '../migrations/0011_donation_invoices.sql?raw';
import migration0012 from '../migrations/0012_audit_credential_rotated.sql?raw';
import migration0013 from '../migrations/0013_admissions.sql?raw';
import migration0014 from '../migrations/0014_usage_notices.sql?raw';
import migration0015FileLinks from '../migrations/0015_file_links.sql?raw';
import migration0016 from '../migrations/0016_tenant_suspension_note.sql?raw';
import migration0017 from '../migrations/0017_audit_suspension.sql?raw';
import migration0018 from '../migrations/0018_donation_invoices_currency_and_state.sql?raw';
import migration0019 from '../migrations/0019_donation_invoice_expiry.sql?raw';
import migration0020 from '../migrations/0020_donation_idempotency_key.sql?raw';
import migration0021 from '../migrations/0021_email_log.sql?raw';
import migration0022 from '../migrations/0022_donation_codes.sql?raw';
import migration0023 from '../migrations/0023_kofi_donations.sql?raw';
import migration0024 from '../migrations/0024_kofi_donation_claims.sql?raw';
import migration0025 from '../migrations/0025_donation_codes_kofi.sql?raw';
import migration0026 from '../migrations/0026_kofi_claim_email_state.sql?raw';
import migration0027 from '../migrations/0027_email_consent.sql?raw';
import migration0028 from '../migrations/0028_account_deletion.sql?raw';
import migration0029 from '../migrations/0029_account_deletion_purge_claim.sql?raw';

/**
 * Account deletion against the real schema (issue #324): the grace columns, idempotent request, due lookup, and the
 * purge's single batch, which keeps money and audit rows under one placeholder and deletes the personal rows last.
 */

const db = env.DB;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

const DROPS = [
  'kofi_donations',
  'donation_codes',
  'email_log',
  'email_unsubscribe_tokens',
  'email_consent',
  'tenant_admissions',
  'usage_notices',
  'file_links',
  'donation_events',
  'donation_invoices',
  'audit_events',
  'usage_rate',
  'tenant_tokens',
  'usage_daily',
  'zotero_credentials',
  'connect_sessions',
  'connect_states',
  'tenants',
  'accounts',
];

async function applySchema(): Promise<void> {
  await db.batch(DROPS.map((table) => db.prepare(`DROP TABLE IF EXISTS ${table}`)));
  const files = [
    migration0001,
    migration0004,
    migration0002,
    migration0010,
    migration0003,
    migration0005,
    migration0006,
    migration0007,
    migration0008,
    migration0011Donation,
    migration0015FileLinks,
    migration0012,
    migration0013,
    migration0014,
    migration0016,
    migration0017,
    migration0009,
    migration0018,
    migration0019,
    migration0020,
    migration0021,
    migration0022,
    migration0023,
    migration0024,
    migration0025,
    migration0026,
    migration0027,
    migration0028,
    migration0029,
  ];
  await db.batch(files.flatMap((sql) => statements(sql)).map((sql) => db.prepare(sql)));
}

async function createAccount(email: string): Promise<number> {
  const account = await new AccountsRepository(db).upsertAccount({
    authIssuer: 'https://accounts.google.com',
    authSubject: `google-${email}`,
    email,
  });
  return account.id;
}

async function createTenant(accountId: number, id: string): Promise<void> {
  await db
    .prepare("INSERT INTO tenants (id, account_id, status, writes_opt_in, created_at) VALUES (?, ?, 'active', 0, ?)")
    .bind(id, accountId, '2026-12-20T00:00:00.000Z')
    .run();
}

async function seedPersonal(accountId: number, tenantId: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        'INSERT INTO zotero_credentials (tenant_id, zotero_user_id, ciphertext, iv, key_version, created_at) VALUES (?, ?, ?, ?, 1, ?)',
      )
      .bind(tenantId, '12345', 'cipher', 'iv', 1000),
    db
      .prepare('INSERT INTO tenant_tokens (token_hash, tenant_id, created_at) VALUES (?, ?, ?)')
      .bind(`hash-${tenantId}`, tenantId, 1000),
    db.prepare('INSERT INTO usage_daily (tenant_id, day, weight) VALUES (?, ?, ?)').bind(tenantId, '2026-12-25', 3),
    db.prepare('INSERT INTO usage_rate (tenant_id, tokens, updated_at) VALUES (?, ?, ?)').bind(tenantId, 1.5, 1000),
    db
      .prepare('INSERT INTO usage_notices (tenant_id, kind, threshold, cycle_key, announced_at) VALUES (?, ?, ?, ?, ?)')
      .bind(tenantId, 'usage', 50, '2026-12-25', 1000),
    db
      .prepare('INSERT INTO tenant_admissions (tenant_id, admitted_at, admitted_by) VALUES (?, ?, ?)')
      .bind(tenantId, 1000, 'test'),
    db
      .prepare('INSERT INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(`session-${tenantId}`, accountId, 1000, 9999999999),
    db
      .prepare(
        'INSERT INTO file_links (token_hash, tenant_id, object_key, filename, expires_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(`link-${tenantId}`, tenantId, 'tenants/x/pdfs/a.pdf', 'a.pdf', 1000),
  ]);
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...binds)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

beforeEach(async () => {
  await applySchema();
});

describe('the account deletion schema and repository (issue #324)', () => {
  it('adds the pending columns, defaults sessions to not pending, and removes the audit FK to tenants', async () => {
    const columns = await db.prepare('PRAGMA table_info(accounts)').all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toEqual(
      expect.arrayContaining(['deletion_requested_at', 'deletion_scheduled_for']),
    );
    const sessionColumns = await db
      .prepare('PRAGMA table_info(connect_sessions)')
      .all<{ name: string; dflt_value: string }>();
    const pending = sessionColumns.results.find((column) => column.name === 'pending');
    expect(pending?.dflt_value).toBe('0');
    const auditForeignKeys = await db.prepare('PRAGMA foreign_key_list(audit_events)').all();
    expect(auditForeignKeys.results).toEqual([]);
    const index = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'accounts_deletion_scheduled'")
      .first<{ name: string }>();
    expect(index?.name).toBe('accounts_deletion_scheduled');
  });

  it('requests idempotently for exactly seven days, lists only due accounts, and cancels back to normal', async () => {
    const accountId = await createAccount('reader@example.com');
    const repository = new AccountDeletionRepository(db);
    const now = 1_800_000_000_000;

    await expect(repository.state(accountId)).resolves.toBeNull();
    const first = await repository.request(accountId, now);
    expect(first).toEqual({ requestedAt: now, scheduledFor: now + ACCOUNT_DELETION_GRACE_MS });
    expect(ACCOUNT_DELETION_GRACE_DAYS).toBe(7);

    const again = await repository.request(accountId, now + 60_000);
    expect(again).toEqual(first);
    await expect(repository.state(accountId)).resolves.toEqual(first);
    await expect(repository.dueAccounts(now + ACCOUNT_DELETION_GRACE_MS - 1)).resolves.toEqual([]);
    await expect(repository.dueAccounts(now + ACCOUNT_DELETION_GRACE_MS)).resolves.toEqual([
      { accountId, email: 'reader@example.com', requestedAt: now, scheduledFor: now + ACCOUNT_DELETION_GRACE_MS },
    ]);

    await repository.cancel(accountId);
    await expect(repository.state(accountId)).resolves.toBeNull();
    await expect(repository.dueAccounts(now + ACCOUNT_DELETION_GRACE_MS + 1)).resolves.toEqual([]);
    const fresh = await repository.request(accountId, now + 10 * ACCOUNT_DELETION_GRACE_MS);
    expect(fresh.requestedAt).toBe(now + 10 * ACCOUNT_DELETION_GRACE_MS);
  });

  it('claims a due account once: cancel is refused after the claim, a lost claim purges nothing, a release re-opens it (#379)', async () => {
    const accountId = await createAccount('reader@example.com');
    const repository = new AccountDeletionRepository(db);
    const now = 1_800_000_000_000;
    const due = now + ACCOUNT_DELETION_GRACE_MS;
    await repository.request(accountId, now);

    // Not due yet: no claim.
    await expect(repository.claimPurge(accountId, due - 1)).resolves.toBe(false);
    await expect(repository.claimPurge(accountId, due)).resolves.toBe(true);
    // A second sweep cannot claim it, and the claimed account leaves the due list.
    await expect(repository.claimPurge(accountId, due + 1)).resolves.toBe(false);
    await expect(repository.dueAccounts(due + 1)).resolves.toEqual([]);

    // Cancel is refused and clears nothing.
    await expect(repository.cancel(accountId)).resolves.toBe(false);
    await expect(repository.state(accountId)).resolves.toMatchObject({ requestedAt: now });

    // A purge that does not hold the claim changes nothing and throws.
    await expect(repository.purge(accountId, 'deleted-user-0000000000000000', null, due + 5)).rejects.toThrow(
      /claim was lost/,
    );
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(1);

    // Releasing it puts the account back in the due list and makes cancel work again.
    await repository.releasePurge(accountId, due);
    await expect(repository.dueAccounts(due + 1)).resolves.toHaveLength(1);
    await expect(repository.cancel(accountId)).resolves.toBe(true);
    await expect(repository.state(accountId)).resolves.toBeNull();
    await expect(repository.claimPurge(accountId, due + 2)).resolves.toBe(false);
  });

  it('lets a later sweep take over a claim older than the lease (#379)', async () => {
    const accountId = await createAccount('reader@example.com');
    const repository = new AccountDeletionRepository(db);
    const now = 1_800_000_000_000;
    const due = now + ACCOUNT_DELETION_GRACE_MS;
    await repository.request(accountId, now);
    await expect(repository.claimPurge(accountId, due)).resolves.toBe(true);
    await expect(repository.claimPurge(accountId, due + ACCOUNT_DELETION_CLAIM_LEASE_MS - 1)).resolves.toBe(false);
    await expect(repository.claimPurge(accountId, due + ACCOUNT_DELETION_CLAIM_LEASE_MS)).resolves.toBe(true);
  });

  it('mints a fresh deleted-user-<hex> placeholder on every call', () => {
    const first = newAccountDeletionPlaceholder();
    const second = newAccountDeletionPlaceholder();
    expect(first).toMatch(/^deleted-user-[0-9a-f]{16}$/);
    expect(second).toMatch(/^deleted-user-[0-9a-f]{16}$/);
    expect(first).not.toBe(second);
  });

  it('purges one account in a batch: personal rows gone, kept rows under one placeholder, another tenant untouched', async () => {
    const accountId = await createAccount('Person@Example.com');
    await createTenant(accountId, 'tenant-one');
    await createTenant(accountId, 'tenant-two');
    await seedPersonal(accountId, 'tenant-one');
    await seedPersonal(accountId, 'tenant-two');

    const otherAccount = await createAccount('other@example.com');
    await createTenant(otherAccount, 'tenant-other');
    await seedPersonal(otherAccount, 'tenant-other');

    await db.batch([
      // Email log: one per tenant, the account welcome key, a matching recipient on another log, and another tenant's row.
      db
        .prepare(
          'INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind('tenant-one', 'key-added', 'a', 'Person@Example.com', 'sent', 1000),
      db
        .prepare(
          'INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(`account:${accountId}`, 'welcome', 'w', 'Person@Example.com', 'sent', 1000),
      db
        .prepare(
          'INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind('some-other-tenant', 'receipt', 'r', 'person@example.com', 'sent', 1000),
      db
        .prepare(
          'INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind('tenant-other', 'key-added', 'o', 'other@example.com', 'sent', 1000),
      // Ko-fi rows: linked to the tenant, matching only by email, and unrelated.
      db
        .prepare(
          'INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind('kofi-linked', 'm1', 'Donation', '5.00', 'USD', 'old-address@example.com', 'Person', 1000, 'pending'),
      db
        .prepare(
          'INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind('kofi-email', 'm2', 'Donation', '3.00', 'USD', 'person@example.com', 'Person Again', 1000, 'pending'),
      db
        .prepare(
          'INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind('kofi-other', 'm3', 'Donation', '4.00', 'USD', 'other@example.com', 'Other', 1000, 'pending'),
      db
        .prepare('UPDATE kofi_donations SET claimed_at = 1000, claimed_tenant_id = ? WHERE kofi_transaction_id = ?')
        .bind('tenant-one', 'kofi-linked'),
      // Invoices, events, codes, audit rows.
      db
        .prepare(
          'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('inv-one', 'tenant-one', '25.00', 1000, 'paid'),
      db
        .prepare(
          'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('inv-two', 'tenant-two', '10.00', 1000, 'paid'),
      db
        .prepare(
          'INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind('evt-one', 'PAYMENT.SALE.COMPLETED', 'tenant-one', '25.00', 1000, 'granted'),
      db
        .prepare(
          'INSERT INTO donation_codes (code_hash, amount, created_at, redeemed_at, redeemed_tenant_id) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('spent-code', '15.00', 1000, 2000, 'tenant-one'),
      db
        .prepare('INSERT INTO donation_codes (code_hash, amount, created_at, redeemed_at) VALUES (?, ?, ?, ?)')
        .bind('open-code', '20.00', 1000, null),
      db
        .prepare(
          "INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, event_id, amount, at) VALUES (?, 'account', ?, 'donation_received', 'donation', ?, ?, ?)",
        )
        .bind('tenant-one', String(accountId), 'evt-one', '25.00', 1000),
    ]);

    const placeholder = newAccountDeletionPlaceholder();
    await db.batch([
      db
        .prepare(
          'INSERT INTO email_consent (address, mail_class, decision, decided_at, shown_text) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('person@example.com', 'marketing', 'granted', 1000, 'Shown text'),
      db
        .prepare(
          'INSERT INTO email_consent (address, mail_class, decision, decided_at, shown_text) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('other@example.com', 'marketing', 'granted', 1000, 'Shown text'),
      db
        .prepare(
          'INSERT INTO email_unsubscribe_tokens (token_hash, address, mail_class, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind('hash-person', 'person@example.com', 'marketing', 1000),
      db
        .prepare(
          'INSERT INTO email_unsubscribe_tokens (token_hash, address, mail_class, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind('hash-other', 'other@example.com', 'marketing', 1000),
    ]);
    const repository = new AccountDeletionRepository(db);
    await repository.request(accountId, 1000);
    const claimedAt = 1000 + ACCOUNT_DELETION_GRACE_MS;
    await expect(repository.claimPurge(accountId, claimedAt)).resolves.toBe(true);
    await repository.purge(accountId, placeholder, 'Person@Example.com', claimedAt);

    // Personal rows for both tenants are gone; the other account's tenant and rows remain.
    await expect(count('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?', accountId)).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM zotero_credentials WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM tenant_tokens WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM usage_daily WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM usage_rate WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM usage_notices WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM tenant_admissions WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM connect_sessions WHERE account_id = ?', accountId)).resolves.toBe(
      0,
    );
    await expect(
      count('SELECT COUNT(*) AS count FROM file_links WHERE tenant_id IN (?, ?)', 'tenant-one', 'tenant-two'),
    ).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', otherAccount)).resolves.toBe(1);
    await expect(
      count('SELECT COUNT(*) AS count FROM email_consent WHERE address = ?', 'person@example.com'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM email_consent WHERE address = ?', 'other@example.com'),
    ).resolves.toBe(1);
    await expect(
      count('SELECT COUNT(*) AS count FROM email_unsubscribe_tokens WHERE address = ?', 'person@example.com'),
    ).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM email_unsubscribe_tokens WHERE address = ?', 'other@example.com'),
    ).resolves.toBe(1);
    await expect(
      count('SELECT COUNT(*) AS count FROM zotero_credentials WHERE tenant_id = ?', 'tenant-other'),
    ).resolves.toBe(1);

    // Email log: person rows and matching recipient under the placeholder, other tenant untouched.
    const logs = await db
      .prepare('SELECT tenant_id, recipient FROM email_log ORDER BY id')
      .all<{ tenant_id: string; recipient: string }>();
    expect(logs.results).toEqual([
      { tenant_id: placeholder, recipient: placeholder },
      { tenant_id: placeholder, recipient: placeholder },
      { tenant_id: placeholder, recipient: placeholder },
      { tenant_id: 'tenant-other', recipient: 'other@example.com' },
    ]);

    // Ko-fi: linked and email-matched rows scrubbed, amounts and outcomes untouched, tenant ref nulled by the FK.
    const kofi = await db
      .prepare(
        'SELECT kofi_transaction_id, email, from_name, amount, outcome, claimed_tenant_id FROM kofi_donations ORDER BY kofi_transaction_id',
      )
      .all<{
        kofi_transaction_id: string;
        email: string | null;
        from_name: string | null;
        amount: string;
        outcome: string;
        claimed_tenant_id: string | null;
      }>();
    expect(kofi.results).toEqual([
      {
        kofi_transaction_id: 'kofi-email',
        email: placeholder,
        from_name: null,
        amount: '3.00',
        outcome: 'pending',
        claimed_tenant_id: null,
      },
      {
        kofi_transaction_id: 'kofi-linked',
        email: placeholder,
        from_name: null,
        amount: '5.00',
        outcome: 'pending',
        claimed_tenant_id: null,
      },
      {
        kofi_transaction_id: 'kofi-other',
        email: 'other@example.com',
        from_name: 'Other',
        amount: '4.00',
        outcome: 'pending',
        claimed_tenant_id: null,
      },
    ]);

    const invoices = await db
      .prepare('SELECT invoice_id, tenant_id, amount, status FROM donation_invoices ORDER BY invoice_id')
      .all<{ invoice_id: string; tenant_id: string; amount: string; status: string }>();
    expect(invoices.results).toEqual([
      { invoice_id: 'inv-one', tenant_id: placeholder, amount: '25.00', status: 'paid' },
      { invoice_id: 'inv-two', tenant_id: placeholder, amount: '10.00', status: 'paid' },
    ]);

    const events = await db
      .prepare('SELECT event_id, tenant_id, amount, outcome FROM donation_events')
      .all<{ event_id: string; tenant_id: string | null; amount: string; outcome: string }>();
    expect(events.results).toEqual([{ event_id: 'evt-one', tenant_id: null, amount: '25.00', outcome: 'granted' }]);

    const codes = await db
      .prepare('SELECT code_hash, amount, redeemed_at, redeemed_tenant_id FROM donation_codes ORDER BY code_hash')
      .all<{ code_hash: string; amount: string; redeemed_at: number | null; redeemed_tenant_id: string | null }>();
    expect(codes.results).toEqual([
      { code_hash: 'open-code', amount: '20.00', redeemed_at: null, redeemed_tenant_id: null },
      { code_hash: 'spent-code', amount: '15.00', redeemed_at: 2000, redeemed_tenant_id: null },
    ]);

    const audits = await db
      .prepare('SELECT tenant_id, actor_kind, actor_id, action, field, event_id, amount FROM audit_events')
      .all<{
        tenant_id: string;
        actor_kind: string;
        actor_id: string | null;
        action: string;
        field: string;
        event_id: string | null;
        amount: string | null;
      }>();
    expect(audits.results).toEqual([
      {
        tenant_id: placeholder,
        actor_kind: 'system',
        actor_id: placeholder,
        action: 'donation_received',
        field: 'donation',
        event_id: 'evt-one',
        amount: '25.00',
      },
    ]);
  });
});
