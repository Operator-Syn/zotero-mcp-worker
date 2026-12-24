import { env } from 'cloudflare:test';
import {
  DONATION_CURRENCY,
  DONATION_INVOICE_SQL,
  DONATION_INVOICE_TTL_MS,
  DONATION_MAX_AMOUNT,
  DONATION_MIN_AMOUNT,
  DonationInvoiceRepository,
  DonationRepository,
  DonationStatementRepository,
  donationAmountAccepted,
  donationIdempotencyKeyAccepted,
  donationInvoice,
  invoiceAmount,
  invoiceTenantId,
  isFullyPaid,
  KOFI_DONATION_MIN_AMOUNT,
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
import migration0018 from '../migrations/0018_donation_invoices_currency_and_state.sql?raw';
import migration0019 from '../migrations/0019_donation_invoice_expiry.sql?raw';
import migration0020 from '../migrations/0020_donation_idempotency_key.sql?raw';
import migration0022 from '../migrations/0022_donation_codes.sql?raw';

/**
 * Issue #64: the donation idempotency record and the invoice arithmetic. The
 * migration is applied by hand so the last test can prove a retired audit
 * action makes the 0008 copy fail loudly; D1 survives across tests here, so
 * every test starts from no schema.
 */

const db = env.DB;
const TENANT = 'tenant-a';
const NOW = 1_700_000_000_000;
const PAID_AT = NOW + 60_000;
const KEY_A = '3f2b8c1e-9a4d-4e7b-8c21-5d6e7f809a1b';
const KEY_B = '0b1c2d3e-4f50-4a61-b072-8394a5b6c7d8';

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
    db.prepare('DROP TABLE IF EXISTS donation_codes'),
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
  await apply(
    migration0001,
    migration0003,
    migration0007,
    migration0008,
    migration0011,
    migration0017,
    migration0018,
    migration0019,
    migration0020,
    migration0022,
  );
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

    await expect(repo.markPaid('INV2-A', PAID_AT)).resolves.toBe(true);
    await expect(statusOf('INV2-A')).resolves.toBe('paid');
    await expect(repo.markPaid('INV2-A', PAID_AT)).resolves.toBe(false);
    await expect(statusOf('INV2-A')).resolves.toBe('paid');
  });

  it('leaves a cancelled row and an unknown id alone', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-B');
    await db.prepare("UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = 'INV2-B'").run();

    await expect(repo.markPaid('INV2-B', PAID_AT)).resolves.toBe(false);
    await expect(statusOf('INV2-B')).resolves.toBe('cancelled');
    await expect(repo.markPaid('INV2-NOPE', PAID_AT)).resolves.toBe(false);
  });

  it('answers a paid invoice to its key as paid, never as pending', async () => {
    const repo = new DonationInvoiceRepository(db);
    await repo.record({ invoiceId: 'INV2-C', tenantId: TENANT, amount: '2.00', createdAt: NOW, idempotencyKey: KEY_A });
    await expect(repo.forIntent(TENANT, KEY_A)).resolves.toMatchObject({ invoiceId: 'INV2-C', status: 'pending' });

    await repo.markPaid('INV2-C', PAID_AT);
    await expect(repo.forIntent(TENANT, KEY_A)).resolves.toMatchObject({ invoiceId: 'INV2-C', status: 'paid' });
  });
});

describe('the ledger row (#161, #166)', () => {
  interface Row {
    status: string;
    currency: string;
    paid_at: number | null;
  }

  async function row(invoiceId: string): Promise<Row | null> {
    return db
      .prepare('SELECT status, currency, paid_at FROM donation_invoices WHERE invoice_id = ?')
      .bind(invoiceId)
      .first<Row>();
  }

  async function send(repo: DonationInvoiceRepository, invoiceId: string): Promise<void> {
    await repo.record({ invoiceId, tenantId: TENANT, amount: '2.00', createdAt: NOW });
  }

  it('stores the currency from the constant, and names it in the invoice payload too', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-CUR');

    await expect(row('INV2-CUR')).resolves.toMatchObject({ currency: DONATION_CURRENCY, paid_at: null });
    expect(DONATION_CURRENCY).toBe('USD');
    const payload = donationInvoice({ tenantId: TENANT, amount: '2.00', email: 'a@b.test', invoiceNumber: 'N' });
    expect(JSON.stringify(payload)).toContain(`"currency_code":"${DONATION_CURRENCY}"`);
  });

  it('markPaid sets the status and paid_at together, once', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-PAID');

    await expect(repo.markPaid('INV2-PAID', PAID_AT)).resolves.toBe(true);
    await expect(row('INV2-PAID')).resolves.toMatchObject({ status: 'paid', paid_at: PAID_AT });

    await expect(repo.markPaid('INV2-PAID', PAID_AT + 1)).resolves.toBe(false);
    await expect(row('INV2-PAID')).resolves.toMatchObject({ status: 'paid', paid_at: PAID_AT });
  });

  it('markReversed moves a paid row only, and keeps its paid_at', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-REV');
    await repo.markPaid('INV2-REV', PAID_AT);

    await expect(repo.markReversed('INV2-REV')).resolves.toBe(true);
    await expect(row('INV2-REV')).resolves.toMatchObject({ status: 'reversed', paid_at: PAID_AT });
    await expect(repo.markReversed('INV2-REV')).resolves.toBe(false);
  });

  it('a reversal never applies to an unpaid invoice: pending, cancelled and unknown stay as they were', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-P');
    await send(repo, 'INV2-C');
    await db.prepare("UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = 'INV2-C'").run();

    await expect(repo.markReversed('INV2-P')).resolves.toBe(false);
    await expect(repo.markReversed('INV2-C')).resolves.toBe(false);
    await expect(repo.markReversed('INV2-NOPE')).resolves.toBe(false);
    await expect(row('INV2-P')).resolves.toMatchObject({ status: 'pending', paid_at: null });
    await expect(row('INV2-C')).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('a reversal never un-pays: a reversed row cannot be marked paid again', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-NOUNPAY');
    await repo.markPaid('INV2-NOUNPAY', PAID_AT);
    await repo.markReversed('INV2-NOUNPAY');

    await expect(repo.markPaid('INV2-NOUNPAY', PAID_AT + 5)).resolves.toBe(false);
    await expect(row('INV2-NOUNPAY')).resolves.toMatchObject({ status: 'reversed', paid_at: PAID_AT });
  });

  it('refuses a status outside the four words', async () => {
    const repo = new DonationInvoiceRepository(db);
    await send(repo, 'INV2-BAD');
    await expect(
      db.prepare("UPDATE donation_invoices SET status = 'refunded' WHERE invoice_id = 'INV2-BAD'").run(),
    ).rejects.toThrow();
  });
});

describe('0018 rebuild', () => {
  it('copies every row from the 0011 table, defaulting currency to USD and paid_at to null', async () => {
    await dropSchema();
    await apply(migration0001, migration0003, migration0007, migration0008, migration0011, migration0017);
    await seedTenant(TENANT);
    await db.batch([
      db
        .prepare(
          "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES ('O1', ?, '1.25', 10, 'pending')",
        )
        .bind(TENANT),
      db
        .prepare(
          "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES ('O2', ?, '5.00', 20, 'paid')",
        )
        .bind(TENANT),
      db
        .prepare(
          "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES ('O3', ?, '9.00', 30, 'cancelled')",
        )
        .bind(TENANT),
    ]);

    await apply(migration0018);

    const rows = await db
      .prepare(
        'SELECT invoice_id, amount, created_at, status, currency, paid_at FROM donation_invoices ORDER BY invoice_id',
      )
      .all();
    expect(rows.results).toEqual([
      { invoice_id: 'O1', amount: '1.25', created_at: 10, status: 'pending', currency: 'USD', paid_at: null },
      { invoice_id: 'O2', amount: '5.00', created_at: 20, status: 'paid', currency: 'USD', paid_at: null },
      { invoice_id: 'O3', amount: '9.00', created_at: 30, status: 'cancelled', currency: 'USD', paid_at: null },
    ]);
    const indexes = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'donation_invoices_tenant'")
      .all();
    expect(indexes.results).toHaveLength(1);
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
    expect(isFullyPaid({ ...PAID_OBJECT, payments: { paid_amount: { currency_code: 'USD', value: '10.01' } } })).toBe(
      true,
    );
  });

  it('refuses a zero-total PAID invoice that moved no money (#210)', () => {
    expect(isFullyPaid({ status: 'PAID', amount: { currency_code: 'USD', value: '0.00' }, payments: [] })).toBe(false);
    expect(
      isFullyPaid({
        status: 'PAID',
        amount: { currency_code: 'USD', value: '0' },
        payments: { paid_amount: { currency_code: 'USD', value: '0.00' } },
      }),
    ).toBe(false);
    // The status that records an external payment is no exception.
    expect(
      isFullyPaid({
        status: 'MARKED_AS_PAID',
        amount: { currency_code: 'USD', value: '0.00' },
        payments: { paid_amount: { currency_code: 'USD', value: '0.00' } },
      }),
    ).toBe(false);
  });

  it('refuses an invoice paid in another currency, or in one it does not name (#210)', () => {
    expect(
      isFullyPaid({
        status: 'PAID',
        amount: { currency_code: 'EUR', value: '10.00' },
        payments: { paid_amount: { currency_code: 'EUR', value: '10.00' } },
      }),
    ).toBe(false);
    // The payment and the total must agree with the rail, not only with each other.
    expect(isFullyPaid({ ...PAID_OBJECT, payments: { paid_amount: { currency_code: 'EUR', value: '10.00' } } })).toBe(
      false,
    );
    expect(isFullyPaid({ ...PAID_OBJECT, amount: { currency_code: 'EUR', value: '10.00' } })).toBe(false);
    // One payment of the pair in another currency is not a USD invoice.
    expect(
      isFullyPaid({
        ...PAID_OBJECT,
        payments: [
          { amount: { currency_code: 'USD', value: '5.00' } },
          { amount: { currency_code: 'EUR', value: '5.00' } },
        ],
      }),
    ).toBe(false);
    // No code at all is unknown, not this one.
    expect(isFullyPaid({ ...PAID_OBJECT, payments: { paid_amount: { value: '10.00' } } })).toBe(false);
    // Another rail is the caller's decision to state, and then it holds.
    expect(
      isFullyPaid(
        {
          status: 'PAID',
          amount: { currency_code: 'EUR', value: '10.00' },
          payments: { paid_amount: { currency_code: 'EUR', value: '10.00' } },
        },
        'EUR',
      ),
    ).toBe(true);
  });

  it('refuses a PAID invoice whose paid amount is short', () => {
    expect(isFullyPaid({ ...PAID_OBJECT, payments: { paid_amount: { currency_code: 'USD', value: '9.99' } } })).toBe(
      false,
    );
    expect(isFullyPaid({ ...PAID_OBJECT, payments: [{ amount: { currency_code: 'USD', value: '5.00' } }] })).toBe(
      false,
    );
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

  it('reads the tenant only from the prefixed reference or memo, never a bare custom_id (#208)', () => {
    // `custom_id` is not evidence: this service never writes it, so a value there was written outside
    // the Worker, and naming a real tenant would buy that tenant a boost nothing shows was a donation.
    expect(invoiceTenantId({ custom_id: TENANT })).toBeNull();
    expect(invoiceTenantId({ detail: { custom_id: TENANT } })).toBeNull();
    expect(invoiceTenantId({ custom_id: TENANT, detail: { custom_id: TENANT } })).toBeNull();
    // The prefix is the rule, so a bare tenant id in the field that survives is still not one.
    expect(invoiceTenantId({ detail: { reference: TENANT } })).toBeNull();
    // The carrier that actually survives PayPal: `custom_id` is dropped at creation.
    expect(invoiceTenantId({ detail: { reference: `eisora-tenant:${TENANT}` } })).toBe(TENANT);
    expect(invoiceTenantId({ detail: { memo: `eisora-tenant:${TENANT}` } })).toBe(TENANT);
    // A prefixed field still answers when a bare one sits beside it.
    expect(invoiceTenantId({ custom_id: 'someone-else', detail: { reference: `eisora-tenant:${TENANT}` } })).toBe(
      TENANT,
    );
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

describe('invoice expiry (#182)', () => {
  const repo = () => new DonationInvoiceRepository(db);
  const LATER = NOW + DONATION_INVOICE_TTL_MS;

  async function send(invoiceId: string, createdAt = NOW): Promise<void> {
    await repo().record({ invoiceId, tenantId: TENANT, amount: '2.00', createdAt });
  }

  async function row(invoiceId: string): Promise<{ status: string; expires_at: number | null } | null> {
    return db.prepare('SELECT status, expires_at FROM donation_invoices WHERE invoice_id = ?').bind(invoiceId).first();
  }

  it('the TTL is 24 hours and every new invoice stores created_at plus it', async () => {
    expect(DONATION_INVOICE_TTL_MS).toBe(86_400_000);
    await send('E-1');
    await expect(row('E-1')).resolves.toEqual({ status: 'pending', expires_at: NOW + 86_400_000 });
  });

  it('expired() returns only pending rows past their expiry, oldest first, capped', async () => {
    await send('OLD-1', NOW);
    await send('OLD-2', NOW + 1000);
    await send('LIVE', NOW + 5000);
    await send('PAID', NOW);
    await send('REV', NOW);
    await send('CAN', NOW);
    await repo().markPaid('PAID', NOW);
    await repo().markPaid('REV', NOW);
    await repo().markReversed('REV');
    await db.prepare("UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = 'CAN'").run();

    const at = LATER + 1000;
    await expect(repo().expired(at, 10)).resolves.toEqual([{ invoiceId: 'OLD-1' }, { invoiceId: 'OLD-2' }]);
    await expect(repo().expired(at, 1)).resolves.toEqual([{ invoiceId: 'OLD-1' }]);
    await expect(repo().expired(NOW + 1, 10)).resolves.toEqual([]);
  });

  it('markCancelled moves an expired pending row once, and never a live, paid or reversed one', async () => {
    await send('M-OLD');
    await send('M-LIVE', NOW + 60_000);
    await send('M-PAID');
    await send('M-REV');
    await repo().markPaid('M-PAID', NOW);
    await repo().markPaid('M-REV', NOW);
    await repo().markReversed('M-REV');

    await expect(repo().markCancelled('M-LIVE', LATER)).resolves.toBe(false);
    await expect(repo().markCancelled('M-PAID', LATER + 1)).resolves.toBe(false);
    await expect(repo().markCancelled('M-REV', LATER + 1)).resolves.toBe(false);
    await expect(repo().markCancelled('M-NOPE', LATER + 1)).resolves.toBe(false);
    await expect(repo().markCancelled('M-OLD', LATER - 1)).resolves.toBe(false);
    await expect(repo().markCancelled('M-OLD', LATER)).resolves.toBe(true);
    await expect(repo().markCancelled('M-OLD', LATER)).resolves.toBe(false);

    await expect(row('M-OLD')).resolves.toMatchObject({ status: 'cancelled' });
    await expect(row('M-LIVE')).resolves.toMatchObject({ status: 'pending' });
    await expect(row('M-PAID')).resolves.toMatchObject({ status: 'paid' });
    await expect(row('M-REV')).resolves.toMatchObject({ status: 'reversed' });
  });

  it('the payload carries the deadline as a UTC due date, and is due on receipt without one', () => {
    const base = { tenantId: TENANT, amount: '2.00', email: 'a@example.com', invoiceNumber: 'N-1' };
    const withDate = donationInvoice({ ...base, expiresAt: Date.UTC(2026, 11, 22, 23, 30) });
    expect((withDate.detail as Record<string, unknown>).payment_term).toEqual({
      term_type: 'DUE_ON_DATE_SPECIFIED',
      due_date: '2026-12-22',
    });
    expect((donationInvoice(base).detail as Record<string, unknown>).payment_term).toEqual({
      term_type: 'DUE_ON_RECEIPT',
    });
  });
});

describe('0019 expiry column', () => {
  it('backfills pending rows with created_at plus 24 hours and leaves every other row NULL', async () => {
    await dropSchema();
    await apply(
      migration0001,
      migration0003,
      migration0007,
      migration0008,
      migration0011,
      migration0017,
      migration0018,
    );
    await seedTenant(TENANT);
    const insert = (id: string, createdAt: number, status: string) =>
      db
        .prepare(
          "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES (?, ?, '1.25', ?, ?)",
        )
        .bind(id, TENANT, createdAt, status);
    await db.batch([
      insert('P', 1000, 'pending'),
      insert('D', 2000, 'paid'),
      insert('R', 3000, 'reversed'),
      insert('C', 4000, 'cancelled'),
    ]);

    await apply(migration0019);

    const rows = await db
      .prepare('SELECT invoice_id, status, expires_at FROM donation_invoices ORDER BY invoice_id')
      .all();
    expect(rows.results).toEqual([
      { invoice_id: 'C', status: 'cancelled', expires_at: null },
      { invoice_id: 'D', status: 'paid', expires_at: null },
      { invoice_id: 'P', status: 'pending', expires_at: 1000 + 86_400_000 },
      { invoice_id: 'R', status: 'reversed', expires_at: null },
    ]);
    const indexes = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'donation_invoices_tenant'")
      .all();
    expect(indexes.results).toHaveLength(1);
  });
});

describe('the intent key (#165)', () => {
  const repo = () => new DonationInvoiceRepository(db);

  async function send(invoiceId: string, tenantId: string, key?: string): Promise<void> {
    await repo().record({
      invoiceId,
      tenantId,
      amount: '2.00',
      createdAt: NOW,
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
  }

  it('forIntent finds the row in every status, and nothing for a key it has not seen', async () => {
    for (const [id, key] of [
      ['I-PEND', '00000000-0000-4000-8000-000000000001'],
      ['I-CANC', '00000000-0000-4000-8000-000000000002'],
      ['I-PAID', '00000000-0000-4000-8000-000000000003'],
      ['I-REV', '00000000-0000-4000-8000-000000000004'],
    ] as const) {
      await send(id, TENANT, key);
    }
    await db.prepare("UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = 'I-CANC'").run();
    await repo().markPaid('I-PAID', PAID_AT);
    await repo().markPaid('I-REV', PAID_AT);
    await repo().markReversed('I-REV');

    const found = await Promise.all(
      [1, 2, 3, 4].map((n) => repo().forIntent(TENANT, `00000000-0000-4000-8000-00000000000${n}`)),
    );
    expect(found.map((row) => [row?.invoiceId, row?.status])).toEqual([
      ['I-PEND', 'pending'],
      ['I-CANC', 'cancelled'],
      ['I-PAID', 'paid'],
      ['I-REV', 'reversed'],
    ]);
    expect(found[0]).toEqual({
      invoiceId: 'I-PEND',
      amount: '2.00',
      status: 'pending',
      createdAt: NOW,
      expiresAt: NOW + DONATION_INVOICE_TTL_MS,
    });
    await expect(repo().forIntent(TENANT, KEY_B)).resolves.toBeNull();
  });

  it('byInvoiceId reads one invoice by PayPal id for its own tenant, and nothing for another tenant or an unknown id', async () => {
    await seedTenant('tenant-b');
    await send('B-1', TENANT, KEY_A);
    await send('B-2', 'tenant-b', KEY_B);
    await repo().markPaid('B-1', PAID_AT);

    await expect(repo().byInvoiceId('B-1', TENANT)).resolves.toEqual({
      invoiceId: 'B-1',
      amount: '2.00',
      currency: DONATION_CURRENCY,
      status: 'paid',
      paidAt: PAID_AT,
    });
    await expect(repo().byInvoiceId('B-2', 'tenant-b')).resolves.toMatchObject({ status: 'pending', paidAt: null });
    // The id is another tenant's, and an id nobody sent: both are no row, never someone else's amount.
    await expect(repo().byInvoiceId('B-2', TENANT)).resolves.toBeNull();
    await expect(repo().byInvoiceId('NOPE', TENANT)).resolves.toBeNull();
  });

  it('hands a lapsed invoice back rather than dropping it, so the route can close it (#243)', async () => {
    // Filtering the expiry here is what left a retry holding a payer URL that takes no money: the row
    // exists, so answering "no such intent" is false, and the invoice then waits for the sweep to be
    // closed. The statement returns it with its expiry and the route closes it with the sweep's own
    // statement, which is the only place the decision and the write can happen together.
    await send('I-LAPSED', TENANT, KEY_A);
    const lapsed = NOW - 1;
    await db.prepare('UPDATE donation_invoices SET expires_at = ? WHERE invoice_id = ?').bind(lapsed, 'I-LAPSED').run();

    await expect(repo().forIntent(TENANT, KEY_A)).resolves.toEqual({
      invoiceId: 'I-LAPSED',
      amount: '2.00',
      status: 'pending',
      createdAt: NOW,
      expiresAt: lapsed,
    });
  });

  it('many rows with no key coexist, and a keyless row is never found by a key', async () => {
    await send('N-1', TENANT);
    await send('N-2', TENANT);
    await send('N-3', TENANT);
    const rows = await db.prepare('SELECT COUNT(*) AS n FROM donation_invoices WHERE idempotency_key IS NULL').first();
    expect(rows).toEqual({ n: 3 });
    await expect(repo().forIntent(TENANT, KEY_A)).resolves.toBeNull();
  });

  it('refuses a second row for one tenant and key, and allows the same key for two tenants', async () => {
    await seedTenant('tenant-b');
    await send('K-1', TENANT, KEY_A);
    await expect(send('K-2', TENANT, KEY_A)).rejects.toThrow();
    await send('K-3', 'tenant-b', KEY_A);

    await expect(repo().forIntent(TENANT, KEY_A)).resolves.toMatchObject({ invoiceId: 'K-1' });
    await expect(repo().forIntent('tenant-b', KEY_A)).resolves.toMatchObject({ invoiceId: 'K-3' });
  });

  it('the key is the 36-character lowercase UUID shape, and nothing else', () => {
    expect(donationIdempotencyKeyAccepted(crypto.randomUUID())).not.toBeNull();
    expect(donationIdempotencyKeyAccepted(KEY_A)).toBe(KEY_A);
    for (const bad of [
      KEY_A.toUpperCase(),
      KEY_A.slice(1),
      `${KEY_A}0`,
      ` ${KEY_A}`,
      KEY_A.replace(/-/g, ''),
      KEY_A.replace('3f2b', 'zz2b'),
      '',
      null,
      undefined,
      12,
      {},
    ]) {
      expect(donationIdempotencyKeyAccepted(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('the resume window and its lookup are retired', async () => {
    const core = (await import('@zmcp/core')) as Record<string, unknown>;
    expect('DONATION_RESUME_WINDOW_MS' in core).toBe(false);
    expect('pending' in DONATION_INVOICE_SQL).toBe(false);
    expect('pendingFor' in repo()).toBe(false);
  });
});

describe('0020 intent column', () => {
  it('adds a nullable key, keeps existing rows NULL and indexes only keyed rows', async () => {
    await dropSchema();
    await apply(
      migration0001,
      migration0003,
      migration0007,
      migration0008,
      migration0011,
      migration0017,
      migration0018,
      migration0019,
    );
    await seedTenant(TENANT);
    await db
      .prepare("INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at) VALUES ('H-1', ?, '1.25', 1)")
      .bind(TENANT)
      .run();
    await db
      .prepare("INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at) VALUES ('H-2', ?, '1.25', 2)")
      .bind(TENANT)
      .run();

    await apply(migration0020);

    const rows = await db
      .prepare('SELECT invoice_id, idempotency_key FROM donation_invoices ORDER BY invoice_id')
      .all();
    expect(rows.results).toEqual([
      { invoice_id: 'H-1', idempotency_key: null },
      { invoice_id: 'H-2', idempotency_key: null },
    ]);
    const index = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'donation_invoices_tenant_intent'")
      .first<{ sql: string }>();
    expect(index?.sql).toContain('WHERE idempotency_key IS NOT NULL');
  });
});

describe('DonationStatementRepository (#171)', () => {
  const repo = () => new DonationStatementRepository(db);

  async function invoiceRow(
    tenantId: string,
    invoiceId: string,
    createdAt: number,
    status = 'paid',
    amount = '10.00',
  ): Promise<void> {
    await db
      .prepare(
        'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, status, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        invoiceId,
        tenantId,
        amount,
        DONATION_CURRENCY,
        createdAt,
        status,
        status === 'paid' || status === 'reversed' ? createdAt + 1000 : null,
      )
      .run();
  }

  async function codeRow(
    hash: string,
    amount: string,
    createdAt: number,
    redeemedAt: number | null,
    tenantId: string | null,
  ): Promise<void> {
    await db
      .prepare(
        'INSERT INTO donation_codes (code_hash, amount, created_at, redeemed_at, redeemed_tenant_id) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(hash, amount, createdAt, redeemedAt, tenantId)
      .run();
  }

  it('merges both rails newest first, carries the rail, and never exposes a code id or hash', async () => {
    await invoiceRow(TENANT, 'INV-OLD', 1_000, 'paid', '10.00');
    await invoiceRow(TENANT, 'INV-NEW', 3_000, 'pending', '1.25');
    await codeRow('hash-spent', '25.00', 500, 2_000, TENANT);
    await codeRow('hash-unspent', '25.00', 500, null, null);
    await seedTenant('tenant-b');
    await codeRow('hash-other', '50.00', 500, 2_500, 'tenant-b');

    const page = await repo().listForTenant(TENANT, null, 10);

    expect(page.hasMore).toBe(false);
    expect(page.rows).toEqual([
      {
        rail: 'PayPal',
        invoiceId: 'INV-NEW',
        amount: '1.25',
        currency: DONATION_CURRENCY,
        status: 'pending',
        createdAt: 3_000,
        paidAt: null,
      },
      {
        rail: 'code',
        amount: '25.00',
        currency: DONATION_CURRENCY,
        status: 'redeemed',
        redeemedAt: 2_000,
      },
      {
        rail: 'PayPal',
        invoiceId: 'INV-OLD',
        amount: '10.00',
        currency: DONATION_CURRENCY,
        status: 'paid',
        createdAt: 1_000,
        paidAt: 2_000,
      },
    ]);
    const serialized = JSON.stringify(page.rows);
    expect(serialized).not.toContain('hash-');
    for (const row of page.rows.filter((candidate) => candidate.rail === 'code')) {
      expect(Object.keys(row).sort()).toEqual(['amount', 'currency', 'rail', 'redeemedAt', 'status']);
    }
  });

  it('keeps an equal-instant group whole across a page boundary and continues strictly older', async () => {
    await invoiceRow(TENANT, 'INV-T', 2_000, 'paid', '10.00');
    await codeRow('hash-t', '25.00', 500, 2_000, TENANT);
    await invoiceRow(TENANT, 'INV-OLD', 1_000, 'pending', '1.25');
    await codeRow('hash-old', '25.00', 500, 1_000, TENANT);

    const first = await repo().listForTenant(TENANT, null, 1);
    expect(first.hasMore).toBe(true);
    expect(
      first.rows.map((row) => (row.rail === 'code' ? `code:${row.redeemedAt}` : `paypal:${row.invoiceId}`)),
    ).toEqual(['paypal:INV-T', 'code:2000']);

    const second = await repo().listForTenant(TENANT, 2_000, 1);
    expect(second.hasMore).toBe(false);
    expect(
      second.rows.map((row) => (row.rail === 'code' ? `code:${row.redeemedAt}` : `paypal:${row.invoiceId}`)),
    ).toEqual(['paypal:INV-OLD', 'code:1000']);
  });

  it('hides a redeemed code whose tenant was deleted, while its redeemed_at remains the spend', async () => {
    await seedTenant('tenant-b');
    await codeRow('hash-gone', '25.00', 500, 2_000, 'tenant-b');
    await db.prepare("DELETE FROM tenants WHERE id = 'tenant-b'").run();

    const stored = await db
      .prepare("SELECT redeemed_at, redeemed_tenant_id FROM donation_codes WHERE code_hash = 'hash-gone'")
      .first<{ redeemed_at: number | null; redeemed_tenant_id: string | null }>();
    expect(stored).toEqual({ redeemed_at: 2_000, redeemed_tenant_id: null });
    await expect(repo().listForTenant(TENANT, null, 10)).resolves.toEqual({ rows: [], hasMore: false });
  });
});

describe('donationAmountAccepted', () => {
  it("keeps PayPal's default floor of 1.25 and ceiling 500.00", () => {
    expect([DONATION_MIN_AMOUNT, DONATION_MAX_AMOUNT]).toEqual(['1.25', '500.00']);
    expect(donationAmountAccepted('1.25')).toBe('1.25');
    expect(donationAmountAccepted('1.24')).toBeNull();
    expect(donationAmountAccepted('500.00')).toBe('500.00');
    expect(donationAmountAccepted('500.01')).toBeNull();
  });

  it("applies Ko-fi's own floor of 1.00 while sharing the ceiling", () => {
    expect(KOFI_DONATION_MIN_AMOUNT).toBe('1.00');
    expect(donationAmountAccepted('1.00', KOFI_DONATION_MIN_AMOUNT)).toBe('1.00');
    expect(donationAmountAccepted('1.24', KOFI_DONATION_MIN_AMOUNT)).toBe('1.24');
    expect(donationAmountAccepted('0.99', KOFI_DONATION_MIN_AMOUNT)).toBeNull();
    expect(donationAmountAccepted('500.00', KOFI_DONATION_MIN_AMOUNT)).toBe('500.00');
    expect(donationAmountAccepted('500.01', KOFI_DONATION_MIN_AMOUNT)).toBeNull();
    expect(donationAmountAccepted('0.00', KOFI_DONATION_MIN_AMOUNT)).toBeNull();
  });
});
