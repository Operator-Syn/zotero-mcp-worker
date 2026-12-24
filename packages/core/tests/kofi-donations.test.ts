import { env } from 'cloudflare:test';
import {
  AuditRepository,
  BOOST_DURATION_DAYS,
  KOFI_DONATION_SQL,
  KOFI_EMAIL_CLAIM_LEASE_MS,
  type KofiDonationInput,
  KofiDonationRepository,
  TenantsRepository,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0004 from '../migrations/0004_accounts.sql?raw';
import migration0007 from '../migrations/0007_audit_events.sql?raw';
import migration0008 from '../migrations/0008_donations.sql?raw';
import migration0012 from '../migrations/0012_audit_credential_rotated.sql?raw';
import migration0017 from '../migrations/0017_audit_suspension.sql?raw';
import migration0023 from '../migrations/0023_kofi_donations.sql?raw';
import migration0024 from '../migrations/0024_kofi_donation_claims.sql?raw';
import migration0026 from '../migrations/0026_kofi_claim_email_state.sql?raw';

/**
 * Issues #278 and #288: the Ko-fi payment record and its claim. The migrations are applied as written, so
 * the primary key, the CHECK and the `claimed_at IS NULL` mutex these tests lean on are the deployment's.
 * D1 survives across tests here, so every test starts from no schema.
 */

const db = env.DB;
const repo = new KofiDonationRepository(db);
const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BOOST_MS = BOOST_DURATION_DAYS * DAY_MS;
const TX = '1234abcd-1234-abcd-1234-abcd1234abcd';
const ADDRESS = 'donor@example.com';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function input(overrides: Partial<KofiDonationInput> = {}): KofiDonationInput {
  return {
    kofiTransactionId: TX,
    messageId: 'message-1',
    type: 'Donation',
    amount: '5.00',
    currency: 'USD',
    email: ADDRESS,
    fromName: 'Jo Donor',
    receivedAt: NOW,
    outcome: 'pending',
    ...overrides,
  };
}

async function count(): Promise<number> {
  return (await db.prepare('SELECT COUNT(*) AS n FROM kofi_donations').first<{ n: number }>())?.n ?? -1;
}

async function person(name = 'donor'): Promise<{ accountId: number; tenantId: string }> {
  const tenants = new TenantsRepository(db);
  const account = await tenants.createAccount({ authIssuer: 'https://accounts.google.com', authSubject: name });
  const tenantId = `acct_${account.id}`;
  await tenants.createTenant({ id: tenantId, accountId: account.id });
  return { accountId: account.id, tenantId };
}

async function boostOf(tenantId: string): Promise<number | null> {
  return (await new TenantsRepository(db).getTenant(tenantId))?.boostUntil ?? null;
}

async function auditOf(tenantId: string) {
  return new AuditRepository(db).listForTenant(tenantId);
}

beforeEach(async () => {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS kofi_donations'),
    db.prepare('DROP TABLE IF EXISTS audit_events'),
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  const migrations = [
    migration0001,
    migration0004,
    migration0003,
    migration0007,
    migration0008,
    migration0012,
    migration0017,
    migration0023,
    migration0024,
    migration0026,
  ];
  await db.batch(migrations.flatMap((sql) => statements(sql)).map((sql) => db.prepare(sql)));
});

describe('KofiDonationRepository.recordIfNew', () => {
  it('owns the first delivery of a payment and stores what it was given', async () => {
    expect(await repo.recordIfNew(input())).toBe(true);
    expect(await repo.byTransaction(TX)).toEqual({
      kofiTransactionId: TX,
      messageId: 'message-1',
      type: 'Donation',
      amount: '5.00',
      currency: 'USD',
      email: ADDRESS,
      fromName: 'Jo Donor',
      receivedAt: NOW,
      outcome: 'pending',
      mailAttempts: 0,
      claimedAt: null,
      claimedTenantId: null,
      emailStatus: 'none',
      emailAttempts: 0,
      emailClaimedAt: null,
      emailSentAt: null,
      emailUpdatedAt: null,
    });
  });

  it('answers false for a second insert of the same transaction and changes nothing', async () => {
    await repo.recordIfNew(input());
    expect(
      await repo.recordIfNew(input({ messageId: 'message-2', email: 'other@example.com', receivedAt: NOW + 1 })),
    ).toBe(false);
    expect(await count()).toBe(1);
    const row = await repo.byTransaction(TX);
    expect(row?.messageId).toBe('message-1');
    expect(row?.email).toBe(ADDRESS);
    expect(row?.receivedAt).toBe(NOW);
  });

  it('keys on the transaction id, so two payments are two rows', async () => {
    expect(await repo.recordIfNew(input())).toBe(true);
    expect(await repo.recordIfNew(input({ kofiTransactionId: 'another' }))).toBe(true);
    expect(await count()).toBe(2);
  });

  it('stores null where the delivery had nothing, and knows no row as null', async () => {
    await repo.recordIfNew(input({ amount: null, currency: null, email: null, fromName: null, outcome: 'no_email' }));
    expect(await repo.byTransaction(TX)).toMatchObject({
      amount: null,
      currency: null,
      email: null,
      outcome: 'no_email',
    });
    expect(await repo.byTransaction('unknown')).toBeNull();
  });

  it('refuses an outcome the schema does not know, and accepts any ignored:<why>', async () => {
    await expect(repo.recordIfNew(input({ outcome: 'granted' as never }))).rejects.toThrow();
    expect(await repo.recordIfNew(input({ outcome: 'ignored:type' }))).toBe(true);
    expect(await repo.recordIfNew(input({ kofiTransactionId: 'b', outcome: 'ignored:currency' }))).toBe(true);
  });

  it('lets two racing inserts of one payment produce exactly one owner', async () => {
    const results = await Promise.all([
      repo.recordIfNew(input()),
      repo.recordIfNew(input()),
      repo.recordIfNew(input()),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await count()).toBe(1);
  });
});

describe('KofiDonationRepository.claimableForEmail', () => {
  it('matches the address case-insensitively, only pending and unclaimed rows, oldest first', async () => {
    await repo.recordIfNew(input({ kofiTransactionId: 'later', email: 'Donor@Example.COM', receivedAt: NOW + 20 }));
    await repo.recordIfNew(input({ kofiTransactionId: 'earlier', email: ADDRESS, receivedAt: NOW + 10 }));
    await repo.recordIfNew(input({ kofiTransactionId: 'ignored', email: ADDRESS, outcome: 'ignored:type' }));
    await repo.recordIfNew(input({ kofiTransactionId: 'no-mail', email: ADDRESS, outcome: 'no_email' }));
    await repo.recordIfNew(input({ kofiTransactionId: 'other', email: 'other@example.com' }));
    // A claimed row is no longer offered.
    const { tenantId } = await person('claimant');
    await repo.recordIfNew(input({ kofiTransactionId: 'claimed', email: ADDRESS, receivedAt: NOW + 5 }));
    expect(await repo.claim('claimed', tenantId, 1, NOW + 30)).not.toBeNull();

    const rows = await repo.claimableForEmail('DONOR@example.com');
    expect(rows.map((row) => row.kofiTransactionId)).toEqual(['earlier', 'later']);
    expect(rows[0]).toMatchObject({ amount: '5.00', currency: 'USD', email: ADDRESS, receivedAt: NOW + 10 });
  });

  it('orders rows with the same instant by transaction id', async () => {
    await repo.recordIfNew(input({ kofiTransactionId: 'b', receivedAt: NOW }));
    await repo.recordIfNew(input({ kofiTransactionId: 'a', receivedAt: NOW }));
    expect((await repo.claimableForEmail(ADDRESS)).map((row) => row.kofiTransactionId)).toEqual(['a', 'b']);
  });

  it('answers an empty list for an unknown address and for a null-address row', async () => {
    await repo.recordIfNew(input({ email: null, outcome: 'no_email' }));
    expect(await repo.claimableForEmail('nobody@example.com')).toEqual([]);
    expect(await repo.claimableForEmail('')).toEqual([]);
  });
});

describe('KofiDonationRepository.claim', () => {
  it('claims a pending payment once: boost, one audit row and claimed columns', async () => {
    const { accountId, tenantId } = await person();
    await repo.recordIfNew(input());

    const claimed = await repo.claim(TX, tenantId, accountId, NOW);
    expect(claimed).toEqual({ amount: '5.00', boostUntil: NOW + BOOST_MS });
    expect(await boostOf(tenantId)).toBe(NOW + BOOST_MS);

    expect(await repo.byTransaction(TX)).toMatchObject({
      outcome: 'pending',
      claimedAt: NOW,
      claimedTenantId: tenantId,
    });
    expect(await auditOf(tenantId)).toEqual([
      {
        tenantId,
        actorKind: 'account',
        actorId: String(accountId),
        action: 'donation_received',
        field: 'donation',
        eventId: null,
        amount: '5.00',
        at: NOW,
      },
    ]);
  });

  it('stacks on a live boost: MAX(existing, now) + the duration, and starts from now when lapsed', async () => {
    const { accountId, tenantId } = await person('a');
    const live = NOW + 10 * DAY_MS;
    await db.prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(live, tenantId).run();
    await repo.recordIfNew(input());
    expect(await repo.claim(TX, tenantId, accountId, NOW)).toEqual({
      amount: '5.00',
      boostUntil: live + BOOST_MS,
    });

    const second = await person('b');
    await db.prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(1_000, second.tenantId).run();
    await repo.recordIfNew(input({ kofiTransactionId: 'lapsed', email: 'other@example.com' }));
    expect(await repo.claim('lapsed', second.tenantId, second.accountId, NOW)).toEqual({
      amount: '5.00',
      boostUntil: NOW + BOOST_MS,
    });
  });

  it('returns null on a second claim and changes nothing', async () => {
    const { accountId, tenantId } = await person();
    await repo.recordIfNew(input());
    const first = await repo.claim(TX, tenantId, accountId, NOW);
    const later = NOW + 3 * DAY_MS;
    expect(await repo.claim(TX, tenantId, accountId, later)).toBeNull();
    expect(await boostOf(tenantId)).toBe(first?.boostUntil);
    expect(await repo.byTransaction(TX)).toMatchObject({ claimedAt: NOW, claimedTenantId: tenantId });
    expect(await auditOf(tenantId)).toHaveLength(1);
  });

  it('writes no boost and no audit for an unknown, ignored, no_email or already-claimed row', async () => {
    const { accountId, tenantId } = await person();
    await repo.recordIfNew(input({ kofiTransactionId: 'ign', outcome: 'ignored:type' }));
    await repo.recordIfNew(input({ kofiTransactionId: 'nomail', outcome: 'no_email', email: 'x@example.com' }));

    expect(await repo.claim('unknown', tenantId, accountId, NOW)).toBeNull();
    expect(await repo.claim('ign', tenantId, accountId, NOW)).toBeNull();
    expect(await repo.claim('nomail', tenantId, accountId, NOW)).toBeNull();
    expect(await boostOf(tenantId)).toBeNull();
    expect(await auditOf(tenantId)).toEqual([]);
    expect((await repo.byTransaction('ign'))?.claimedAt).toBeNull();
    expect((await repo.byTransaction('nomail'))?.claimedAt).toBeNull();

    await repo.recordIfNew(input({ kofiTransactionId: 'claimed', email: 'c@example.com' }));
    const other = await person('other');
    expect(await repo.claim('claimed', tenantId, accountId, NOW)).not.toBeNull();
    expect(await repo.claim('claimed', other.tenantId, other.accountId, NOW + 1)).toBeNull();
    expect(await boostOf(other.tenantId)).toBeNull();
    expect(await auditOf(other.tenantId)).toEqual([]);
  });

  it('lets two racing claims produce exactly one boost and one audit row', async () => {
    const { accountId, tenantId } = await person();
    await repo.recordIfNew(input());
    const results = await Promise.all([
      repo.claim(TX, tenantId, accountId, NOW),
      repo.claim(TX, tenantId, accountId, NOW),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(await boostOf(tenantId)).toBe(NOW + BOOST_MS);
    expect(await auditOf(tenantId)).toHaveLength(1);
  });
});

describe('KofiDonationRepository.claimEmail and settlement', () => {
  it('grants the first claim, increments the attempt and records the claim instant', async () => {
    await repo.recordIfNew(input());
    expect(await repo.claimEmail(TX, NOW)).toEqual({ outcome: 'granted', attempt: 1 });
    expect(await repo.byTransaction(TX)).toMatchObject({
      emailStatus: 'sending',
      emailAttempts: 1,
      emailClaimedAt: NOW,
      emailSentAt: null,
      emailUpdatedAt: NOW,
    });
  });

  it('lets two racing claims produce exactly one grant', async () => {
    await repo.recordIfNew(input());
    const results = await Promise.all([repo.claimEmail(TX, NOW), repo.claimEmail(TX, NOW), repo.claimEmail(TX, NOW)]);
    expect(results.filter((result) => result.outcome === 'granted')).toHaveLength(1);
    expect(results.filter((result) => result.outcome === 'in_progress')).toHaveLength(2);
    expect((await repo.byTransaction(TX))?.emailAttempts).toBe(1);
  });

  it('refuses a replay after the email was sent', async () => {
    await repo.recordIfNew(input());
    expect(await repo.claimEmail(TX, NOW)).toEqual({ outcome: 'granted', attempt: 1 });
    expect(await repo.markEmailSent(TX, 1, NOW + 5)).toBe(true);
    expect(await repo.claimEmail(TX, NOW + 10)).toEqual({ outcome: 'sent', attempt: null });
    expect(await repo.byTransaction(TX)).toMatchObject({
      emailStatus: 'sent',
      emailAttempts: 1,
      emailSentAt: NOW + 5,
    });
  });

  it('lets a failed send be claimed again and increments the attempt', async () => {
    await repo.recordIfNew(input());
    expect(await repo.claimEmail(TX, NOW)).toEqual({ outcome: 'granted', attempt: 1 });
    expect(await repo.markEmailFailed(TX, 1, NOW + 5)).toBe(true);
    expect(await repo.byTransaction(TX)).toMatchObject({ emailStatus: 'failed', emailAttempts: 1 });
    expect(await repo.claimEmail(TX, NOW + 10)).toEqual({ outcome: 'granted', attempt: 2 });
    expect(await repo.byTransaction(TX)).toMatchObject({
      emailStatus: 'sending',
      emailAttempts: 2,
      emailClaimedAt: NOW + 10,
    });
  });

  it('reclaims a sending claim only after the lease expires', async () => {
    await repo.recordIfNew(input());
    expect(await repo.claimEmail(TX, NOW)).toEqual({ outcome: 'granted', attempt: 1 });
    expect(await repo.claimEmail(TX, NOW + KOFI_EMAIL_CLAIM_LEASE_MS - 1)).toEqual({
      outcome: 'in_progress',
      attempt: null,
    });
    expect(await repo.claimEmail(TX, NOW + KOFI_EMAIL_CLAIM_LEASE_MS)).toEqual({ outcome: 'granted', attempt: 2 });
    expect(await repo.byTransaction(TX)).toMatchObject({
      emailStatus: 'sending',
      emailAttempts: 2,
      emailClaimedAt: NOW + KOFI_EMAIL_CLAIM_LEASE_MS,
    });
  });

  it('refuses a claim for an unknown, ignored, no_email or already-claimed payment', async () => {
    await repo.recordIfNew(input({ kofiTransactionId: 'ign', outcome: 'ignored:type' }));
    await repo.recordIfNew(input({ kofiTransactionId: 'nomail', outcome: 'no_email' }));
    await repo.recordIfNew(input({ kofiTransactionId: 'claimed' }));
    const { accountId, tenantId } = await person();
    expect(await repo.claim('claimed', tenantId, accountId, NOW)).not.toBeNull();

    for (const target of ['unknown', 'ign', 'nomail', 'claimed']) {
      expect(await repo.claimEmail(target, NOW), target).toEqual({ outcome: 'not_claimable', attempt: null });
    }
    expect(await count()).toBe(3);
  });

  it('settles only the current attempt, so a stale execution cannot overwrite a newer claim', async () => {
    await repo.recordIfNew(input());
    expect(await repo.claimEmail(TX, NOW)).toEqual({ outcome: 'granted', attempt: 1 });
    expect(await repo.markEmailFailed(TX, 1, NOW + 5)).toBe(true);
    expect(await repo.claimEmail(TX, NOW + 10)).toEqual({ outcome: 'granted', attempt: 2 });

    expect(await repo.markEmailSent(TX, 1, NOW + 15)).toBe(false);
    expect(await repo.markEmailFailed(TX, 1, NOW + 15)).toBe(false);
    expect(await repo.byTransaction(TX)).toMatchObject({ emailStatus: 'sending', emailAttempts: 2 });

    expect(await repo.markEmailSent(TX, 2, NOW + 20)).toBe(true);
    expect(await repo.markEmailFailed(TX, 2, NOW + 25)).toBe(false);
    expect(await repo.byTransaction(TX)).toMatchObject({ emailStatus: 'sent', emailAttempts: 2 });
  });

  it('keeps the state row free of the donor address and the redeem code', async () => {
    await repo.recordIfNew(input());
    await repo.claimEmail(TX, NOW);
    await repo.markEmailSent(TX, 1, NOW + 5);
    const row = await repo.byTransaction(TX);
    const state = {
      emailStatus: row?.emailStatus,
      emailAttempts: row?.emailAttempts,
      emailClaimedAt: row?.emailClaimedAt,
      emailSentAt: row?.emailSentAt,
      emailUpdatedAt: row?.emailUpdatedAt,
    };
    expect(JSON.stringify(state)).not.toContain(ADDRESS);
    expect(Object.keys(state).sort()).toEqual([
      'emailAttempts',
      'emailClaimedAt',
      'emailSentAt',
      'emailStatus',
      'emailUpdatedAt',
    ]);
  });
});

describe('the statements', () => {
  it('are constants with placeholders and no interpolated value', () => {
    for (const sql of Object.values(KOFI_DONATION_SQL)) {
      expect(sql).toMatch(/\?1/);
      expect(sql).not.toMatch(/\$\{|'[0-9a-f-]{8,}'/);
    }
  });
});
