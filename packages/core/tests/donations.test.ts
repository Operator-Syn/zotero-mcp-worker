import { env } from 'cloudflare:test';
import {
  DonationInvoiceRepository,
  DonationRepository,
  donationInvoice,
  invoiceAmount,
  invoiceTenantId,
  isFullyPaid,
  TENANT_REFERENCE_PREFIX,
  TenantsRepository,
} from '@zmcp/core';
import { beforeEach, describe, expect, it } from 'vitest';
import migration0001 from '../migrations/0001_tenants.sql?raw';
import migration0003 from '../migrations/0003_tenant_boost.sql?raw';
import migration0007 from '../migrations/0007_audit_events.sql?raw';
import migration0008 from '../migrations/0008_donations.sql?raw';
import migration0011 from '../migrations/0011_donation_invoices.sql?raw';
import migration0017 from '../migrations/0017_audit_suspension.sql?raw';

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
    db.prepare('DROP TABLE IF EXISTS donation_invoices'),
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
  await apply(migration0001, migration0003, migration0007, migration0008, migration0011, migration0017);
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

describe('DonationInvoiceRepository.markPaid', () => {
  async function statusOf(invoiceId: string): Promise<string | undefined> {
    const row = await db
      .prepare('SELECT status FROM donation_invoices WHERE invoice_id = ?')
      .bind(invoiceId)
      .first<{ status: string }>();
    return row?.status;
  }

  async function send(repo: DonationInvoiceRepository, invoiceId: string): Promise<void> {
    await repo.record({ invoiceId, tenantId: TENANT, amount: '2.00', createdAt: NOW });
  }

  it('moves a pending row to paid, and a second call moves nothing', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-A');

    await expect(repo.markPaid('INV2-A')).resolves.toBe(true);
    await expect(statusOf('INV2-A')).resolves.toBe('paid');
    await expect(repo.markPaid('INV2-A')).resolves.toBe(false);
    await expect(statusOf('INV2-A')).resolves.toBe('paid');
  });

  it('leaves a cancelled row and an unknown id alone', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-B');
    await db.prepare("UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = 'INV2-B'").run();

    await expect(repo.markPaid('INV2-B')).resolves.toBe(false);
    await expect(statusOf('INV2-B')).resolves.toBe('cancelled');
    await expect(repo.markPaid('INV2-NOPE')).resolves.toBe(false);
  });

  it('does not hand a paid invoice back to the resume lookup', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-C');
    await expect(repo.pendingFor(TENANT, '2.00', NOW)).resolves.toMatchObject({ invoiceId: 'INV2-C' });

    await repo.markPaid('INV2-C');
    await expect(repo.pendingFor(TENANT, '2.00', NOW)).resolves.toBeNull();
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

describe('donationInvoice', () => {
  const INVOICE = {
    tenantId: TENANT,
    amount: '10.00',
    email: 'donor@example.com',
    invoiceNumber: 'EISORA-1',
  };

  it('names the tenant in reference and memo, and the webhook reads it back', () => {
    const payload = donationInvoice(INVOICE);
    const detail = payload.detail as Record<string, unknown>;
    expect(detail.reference).toBe(`${TENANT_REFERENCE_PREFIX}${TENANT}`);
    expect(detail.memo).toBe(`${TENANT_REFERENCE_PREFIX}${TENANT}`);
    // The round trip is the point: what the builder writes is what the webhook reads.
    expect(invoiceTenantId(payload)).toBe(TENANT);
  });

  it('has no id of its own, has items, and keeps the amount as the exact string given', () => {
    const payload = donationInvoice({ ...INVOICE, amount: '250.00' });
    const item = (payload.items as Record<string, unknown>[])[0] as Record<string, unknown>;

    expect(payload).not.toHaveProperty('id');
    expect(payload.items).toHaveLength(1);
    expect(item).toMatchObject({ quantity: '1', unit_of_measure: 'QUANTITY' });
    expect((item.unit_amount as Record<string, unknown>).value).toBe('250.00');

    const detail = payload.detail as Record<string, unknown>;
    expect(detail.currency_code).toBe('USD');
    expect(detail.invoice_number).toBe('EISORA-1');
    expect(detail.payment_term).toEqual({ term_type: 'DUE_ON_RECEIPT' });
    const recipient = (payload.primary_recipients as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(recipient.billing_info).toEqual({ email_address: 'donor@example.com' });
  });

  it('refuses anything that is not a positive plain decimal, and passes the rest through unchanged', () => {
    for (const amount of ['', '0', '0.00', '-5', '1e3', '10.999', '1,000', ' 10', '10.'] as const) {
      expect(() => donationInvoice({ ...INVOICE, amount }), amount).toThrow();
    }
    expect(() => donationInvoice({ ...INVOICE, amount: 10 as unknown as string })).toThrow();

    for (const amount of ['10', '10.00', '0.50', '250.00'] as const) {
      const payload = donationInvoice({ ...INVOICE, amount });
      const item = (payload.items as Record<string, unknown>[])[0] as Record<string, unknown>;
      expect((item.unit_amount as Record<string, unknown>).value).toBe(amount);
    }
  });

  it('puts only strings in the payload, never a coerced number', () => {
    const leaves: unknown[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const entry of value) walk(entry);
      } else if (value !== null && typeof value === 'object') {
        for (const entry of Object.values(value)) walk(entry);
      } else {
        leaves.push(value);
      }
    };
    walk(donationInvoice(INVOICE));

    expect(leaves.length).toBeGreaterThan(0);
    for (const leaf of leaves) expect(typeof leaf).toBe('string');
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
