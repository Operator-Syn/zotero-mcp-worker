import { env } from 'cloudflare:test';
import { KOFI_DONATION_SQL, type KofiDonationInput, KofiDonationRepository, kofiOutcomeRetryable } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0023 from '../migrations/0023_kofi_donations.sql?raw';

/**
 * Issue #278: the Ko-fi payment record. The migration is applied as written, so the primary key and the
 * CHECK these tests lean on are the deployment's. D1 survives across tests here, so every test starts from
 * no table.
 */

const db = env.DB;
const repo = new KofiDonationRepository(db);
const NOW = 1_700_000_000_000;
const TX = '1234abcd-1234-abcd-1234-abcd1234abcd';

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
    email: 'donor@example.com',
    fromName: 'Jo Donor',
    receivedAt: NOW,
    outcome: 'pending',
    ...overrides,
  };
}

async function count(): Promise<number> {
  return (await db.prepare('SELECT COUNT(*) AS n FROM kofi_donations').first<{ n: number }>())?.n ?? -1;
}

beforeEach(async () => {
  await db.prepare('DROP TABLE IF EXISTS kofi_donations').run();
  await db.batch(statements(migration0023).map((sql) => db.prepare(sql)));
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
      email: 'donor@example.com',
      fromName: 'Jo Donor',
      receivedAt: NOW,
      outcome: 'pending',
      mailAttempts: 0,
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
    expect(row?.email).toBe('donor@example.com');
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

describe('outcomes and retryability', () => {
  it('names exactly pending and mail_failed as retryable', () => {
    expect(kofiOutcomeRetryable('pending')).toBe(true);
    expect(kofiOutcomeRetryable('mail_failed')).toBe(true);
    for (const outcome of ['code_sent', 'no_email', 'ignored:type', 'ignored:currency', 'ignored:amount', '']) {
      expect(kofiOutcomeRetryable(outcome), outcome).toBe(false);
    }
  });

  it('moves pending to mail_failed, back to mail_failed, and on to code_sent', async () => {
    await repo.recordIfNew(input());
    expect(await repo.settle(TX, 'mail_failed')).toBe(true);
    expect((await repo.byTransaction(TX))?.outcome).toBe('mail_failed');
    expect(await repo.settle(TX, 'mail_failed')).toBe(true);
    expect(await repo.settle(TX, 'code_sent')).toBe(true);
    expect((await repo.byTransaction(TX))?.outcome).toBe('code_sent');
  });

  it('never rewrites a final outcome', async () => {
    await repo.recordIfNew(input());
    await repo.settle(TX, 'code_sent');
    expect(await repo.settle(TX, 'mail_failed')).toBe(false);
    expect((await repo.byTransaction(TX))?.outcome).toBe('code_sent');

    await repo.recordIfNew(input({ kofiTransactionId: 'ign', outcome: 'ignored:amount' }));
    expect(await repo.settle('ign', 'code_sent')).toBe(false);
    expect((await repo.byTransaction('ign'))?.outcome).toBe('ignored:amount');
    expect(await repo.settle('unknown', 'code_sent')).toBe(false);
  });
});

describe('the attempt counter', () => {
  it('counts 1, 2, 3 across retries and stores it', async () => {
    await repo.recordIfNew(input());
    expect(await repo.beginAttempt(TX)).toBe(1);
    await repo.settle(TX, 'mail_failed');
    expect(await repo.beginAttempt(TX)).toBe(2);
    await repo.settle(TX, 'mail_failed');
    expect(await repo.beginAttempt(TX)).toBe(3);
    expect((await repo.byTransaction(TX))?.mailAttempts).toBe(3);
  });

  it('answers null, and counts nothing, once the outcome is final or the payment unknown', async () => {
    await repo.recordIfNew(input());
    expect(await repo.beginAttempt(TX)).toBe(1);
    await repo.settle(TX, 'code_sent');
    expect(await repo.beginAttempt(TX)).toBeNull();
    expect((await repo.byTransaction(TX))?.mailAttempts).toBe(1);

    await repo.recordIfNew(input({ kofiTransactionId: 'ign', outcome: 'ignored:type' }));
    expect(await repo.beginAttempt('ign')).toBeNull();
    expect(await repo.beginAttempt('unknown')).toBeNull();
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
