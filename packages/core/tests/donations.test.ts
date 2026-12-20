import { env } from 'cloudflare:test';
import { DonationRepository, invoiceAmount, invoiceTenantId, isFullyPaid, TenantsRepository } from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0007 from '../migrations/0007_audit_events.sql?raw';
import migration0008 from '../migrations/0008_donations.sql?raw';

/**
 * Issue #64: the donation idempotency record and the invoice arithmetic. The
 * migration is applied by hand so the last test can prove a retired audit
 * action makes the 0008 copy fail loudly; D1 survives across tests here, so
 * every test starts from no schema.
 */

const db = env.DB;
const TENANT = 'tenant-a';
const NOW = 1_700_000_000_000;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function apply(...migrations: string[]): Promise<D1Result<unknown>[]> {
  return db.batch(migrations.flatMap(statements).map((sql) => db.prepare(sql)));
}

async function dropSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS audit_events_new'),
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
  const account = await repo.createAccount({
    authIssuer: 'https://auth.example',
    authSubject: `subject-${tenantId}`,
  });
  await repo.createTenant({ id: tenantId, accountId: account.id });
}

interface DonationRow {
  event_id: string;
  event_type: string;
  tenant_id: string | null;
  amount: string | null;
  received_at: number;
  outcome: string | null;
}

async function donationRows(): Promise<DonationRow[]> {
  const result = await db
    .prepare(
      'SELECT event_id, event_type, tenant_id, amount, received_at, outcome FROM donation_events ORDER BY event_id',
    )
    .all<DonationRow>();
  return result.results;
}

const PAID_OBJECT = {
  status: 'PAID',
  amount: { currency_code: 'USD', value: '10.00' },
  payments: { paid_amount: { currency_code: 'USD', value: '10.00' } },
};

beforeEach(async () => {
  await dropSchema();
  await apply(migration0001, migration0003, migration0007, migration0008);
  await seedTenant(TENANT);
});

describe('DonationRepository', () => {
  it('records the first delivery and refuses to create a replay', async () => {
    const repo = new DonationRepository(db);
    const event = { eventType: 'INVOICING.INVOICE.PAID', tenantId: TENANT, amount: '10.00', receivedAt: NOW };

    await expect(repo.recordIfNew('WH-EVENT-1', event)).resolves.toBe(true);
    await expect(repo.recordIfNew('WH-EVENT-1', event)).resolves.toBe(false);

    await expect(donationRows()).resolves.toEqual([
      {
        event_id: 'WH-EVENT-1',
        event_type: 'INVOICING.INVOICE.PAID',
        tenant_id: TENANT,
        amount: '10.00',
        received_at: NOW,
        outcome: null,
      },
    ]);
  });

  it('records the outcome after the side effect and refuses one outside the three shapes', async () => {
    const repo = new DonationRepository(db);
    await repo.recordIfNew('WH-EVENT-1', {
      eventType: 'INVOICING.INVOICE.PAID',
      tenantId: TENANT,
      amount: '10.00',
      receivedAt: NOW,
    });

    await repo.outcome('WH-EVENT-1', 'granted');
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'granted' }]);

    await expect(repo.outcome('WH-EVENT-1', 'maybe' as never)).rejects.toThrow();
    await repo.outcome('WH-EVENT-1', 'refused:unknown_tenant');
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'refused:unknown_tenant' }]);
  });

  it('lets a delivery name no tenant, keeping the payment record after the tenant goes', async () => {
    const repo = new DonationRepository(db);
    await repo.recordIfNew('WH-EVENT-NO-TENANT', {
      eventType: 'INVOICING.INVOICE.PAID',
      tenantId: null,
      amount: '10.00',
      receivedAt: NOW,
    });

    await expect(donationRows()).resolves.toMatchObject([{ tenant_id: null }]);
  });
});

describe('isFullyPaid', () => {
  it('accepts PAID when the paid amount covers the total, in both PayPal payment shapes', () => {
    expect(isFullyPaid(PAID_OBJECT)).toBe(true);
    expect(
      isFullyPaid({
        status: 'PAID',
        amount: { currency_code: 'USD', value: '10.00' },
        payments: [
          { amount: { currency_code: 'USD', value: '5.00' } },
          { amount: { currency_code: 'USD', value: '5.00' } },
        ],
      }),
    ).toBe(true);
    expect(isFullyPaid({ ...PAID_OBJECT, payments: { paid_amount: { value: '10.01' } } })).toBe(true);
  });

  it('refuses a PAID invoice whose paid amount is short', () => {
    expect(isFullyPaid({ ...PAID_OBJECT, payments: { paid_amount: { value: '9.99' } } })).toBe(false);
    expect(isFullyPaid({ ...PAID_OBJECT, payments: [{ amount: { value: '5.00' } }] })).toBe(false);
  });

  it('treats a recorded payment as settled, and refuses the statuses that mean money is still owed', () => {
    // Measured: recording an external payment settles the invoice as MARKED_AS_PAID.
    expect(isFullyPaid({ ...PAID_OBJECT, status: 'MARKED_AS_PAID' })).toBe(true);
    expect(isFullyPaid({ ...PAID_OBJECT, status: 'PAYMENT_PENDING' })).toBe(false);
    expect(isFullyPaid({ ...PAID_OBJECT, status: 'PARTIALLY_PAID' })).toBe(false);
    expect(isFullyPaid({ ...PAID_OBJECT, status: 'SENT' })).toBe(false);
  });

  it('refuses an invoice with no total or no paid amount rather than treating it as zero', () => {
    expect(isFullyPaid({ status: 'PAID', payments: { paid_amount: { value: '10.00' } } })).toBe(false);
    expect(isFullyPaid({ status: 'PAID', amount: { value: '10.00' } })).toBe(false);
    expect(isFullyPaid({ status: 'PAID', amount: { value: 'ten' }, payments: { paid_amount: { value: 'ten' } } })).toBe(
      false,
    );
    expect(isFullyPaid(null)).toBe(false);
    expect(isFullyPaid('PAID')).toBe(false);
  });
});

describe('invoice fields', () => {
  it('reads the amount that was paid, falling back to the invoice total', () => {
    expect(invoiceAmount(PAID_OBJECT)).toBe('10.00');
    expect(invoiceAmount({ ...PAID_OBJECT, payments: { paid_amount: { value: '4.50' } } })).toBe('4.50');
    expect(
      invoiceAmount({
        status: 'PAID',
        amount: { value: '10.00' },
        payments: [{ amount: { value: '3.00' } }, { amount: { value: '7.00' } }],
      }),
    ).toBe('10');
    expect(invoiceAmount({ status: 'PAID', amount: { value: '10.00' } })).toBe('10.00');
    expect(invoiceAmount(null)).toBeNull();
  });

  it('reads custom_id from the invoice or its detail, and nothing else as a tenant', () => {
    expect(invoiceTenantId({ custom_id: TENANT })).toBe(TENANT);
    expect(invoiceTenantId({ detail: { custom_id: TENANT } })).toBe(TENANT);
    expect(invoiceTenantId({ detail: { reference: TENANT } })).toBeNull();
    // The carrier that actually survives PayPal: `custom_id` is dropped at creation.
    expect(invoiceTenantId({ detail: { reference: `eisora-tenant:${TENANT}` } })).toBe(TENANT);
    expect(invoiceTenantId({ detail: { memo: `eisora-tenant:${TENANT}` } })).toBe(TENANT);
    expect(invoiceTenantId({ detail: { reference: 'eisora-tenant:' } })).toBeNull();
    expect(invoiceTenantId({ detail: { reference: 'deal-ref' } })).toBeNull();
    // Longer than the prefix, so a missing check would slice it into a plausible tenant.
    expect(invoiceTenantId({ detail: { reference: 'deal-reference-for-12345' } })).toBeNull();
    expect(invoiceTenantId({ custom_id: '' })).toBeNull();
    expect(invoiceTenantId(null)).toBeNull();
  });
});

describe('0008 audit rebuild', () => {
  it('fails loudly instead of dropping a row that still holds a retired action', async () => {
    await dropSchema();
    await apply(migration0001, migration0003, migration0007);
    await seedTenant(TENANT);
    await db
      .prepare(
        "INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, at) VALUES (?, 'operator', 'op-1', 'suspended', 'status', 1)",
      )
      .bind(TENANT)
      .run();

    await expect(apply(migration0008)).rejects.toThrow();

    const rows = await db.prepare('SELECT action FROM audit_events').all<{ action: string }>();
    await expect(rows.results).toEqual([{ action: 'suspended' }]);
  });
});
