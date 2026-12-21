import { effectiveLimits, TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { db, resetSchema, seed, TEST_ENV, tenantA } from './helpers/isolation';

/**
 * Issue #64: `POST /paypal/webhook`. Every delivery is verified by postback
 * before the body is used, the donation record makes a replay free, only a
 * fully paid invoice grants, and every handled event answers `200`. PayPal is
 * stubbed at the global fetch: the configured base is a test host, so a missed
 * stub fails on DNS instead of reaching the real API.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const TENANT = 'tenant-a';
const DAY = 24 * 60 * 60 * 1000;
const THIRTY_DAYS = 30 * DAY;
const PAID = 'INVOICING.INVOICE.PAID';
const REFUNDED = 'INVOICING.INVOICE.REFUNDED';

interface PayPalCall {
  url: URL;
  body: Record<string, unknown> | null;
}

let paypalCalls: PayPalCall[] = [];

function stubPaypal(status: 'SUCCESS' | 'FAILURE' = 'SUCCESS'): void {
  paypalCalls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const raw = typeof init?.body === 'string' ? init.body : null;
      paypalCalls.push({
        url,
        body: raw?.startsWith('{') === true ? (JSON.parse(raw as string) as Record<string, unknown>) : null,
      });
      if (url.pathname === '/v1/oauth2/token') return Response.json({ access_token: 'test-access-token' });
      if (url.pathname === '/v1/notifications/verify-webhook-signature') {
        return Response.json({ verification_status: status });
      }
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
}

function envFor(): Env {
  return { ...(TEST_ENV as unknown as Record<string, unknown>) } as unknown as Env;
}

interface InvoiceOverrides {
  status?: string;
  custom_id?: string | null;
  total?: string;
  paid?: string;
}

function invoice(overrides: InvoiceOverrides = {}): Record<string, unknown> {
  const total = overrides.total ?? '10.00';
  const paid = overrides.paid ?? total;
  const resource: Record<string, unknown> = {
    id: 'INV2-TEST-0001',
    status: overrides.status ?? 'PAID',
    amount: { currency_code: 'USD', value: total },
    payments: { paid_amount: { currency_code: 'USD', value: paid } },
  };
  const tenant = overrides.custom_id === undefined ? TENANT : overrides.custom_id;
  const detail: Record<string, unknown> = { currency_code: 'USD' };
  if (tenant !== null) detail.reference = `eisora-tenant:${tenant}`;
  resource.detail = detail;
  return resource;
}

function paypalEvent(id: string, eventType: string, invoiceBody: Record<string, unknown>): Record<string, unknown> {
  // Measured against a live sandbox delivery: `resource` is a wrapper around `invoice`.
  return { id, create_time: '2026-12-20T10:30:45Z', event_type: eventType, resource: { invoice: invoiceBody } };
}

const SIGNATURE_HEADERS: Record<string, string> = {
  'paypal-transmission-id': 'transmission-1',
  'paypal-transmission-time': '2026-12-20T10:30:45Z',
  'paypal-transmission-sig': 'signature-1',
  'paypal-cert-url': 'https://api-m.paypal.test/cert.pem',
  'paypal-auth-algo': 'SHA256withRSA',
};

function webhookRequest(event: Record<string, unknown>, headers: Record<string, string> = SIGNATURE_HEADERS): Request {
  return new Request(new URL('/paypal/webhook', String(TEST_ENV.MCP_RESOURCE)), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(event),
  });
}

function deliver(event: Record<string, unknown>, headers?: Record<string, string>): Promise<Response> {
  return worker.fetch(webhookRequest(event, headers), envFor(), CTX);
}

interface DonationRow {
  event_id: string;
  event_type: string;
  tenant_id: string | null;
  amount: string | null;
  received_at: number;
  outcome: string | null;
}

interface AuditRow {
  tenant_id: string;
  actor_kind: string;
  actor_id: string | null;
  action: string;
  field: string;
  event_id: string | null;
  amount: string | null;
  at: number;
}

async function donationRows(): Promise<DonationRow[]> {
  const result = await db()
    .prepare(
      'SELECT event_id, event_type, tenant_id, amount, received_at, outcome FROM donation_events ORDER BY event_id',
    )
    .all<DonationRow>();
  return result.results;
}

async function auditRows(): Promise<AuditRow[]> {
  const result = await db()
    .prepare(
      'SELECT tenant_id, actor_kind, actor_id, action, field, event_id, amount, at FROM audit_events ORDER BY id',
    )
    .all<AuditRow>();
  return result.results;
}

async function boostUntil(): Promise<number | null> {
  const tenant = await new TenantsRepository(db()).getTenant(TENANT);
  if (tenant === null) throw new Error('seeded tenant disappeared');
  return tenant.boostUntil;
}

beforeEach(async () => {
  await resetSchema();
  vi.unstubAllGlobals();
  await seed(tenantA());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /paypal/webhook', () => {
  it('a verified, fully paid invoice grants exactly one boost and doubles the tenant limits', async () => {
    stubPaypal();
    const start = Date.now();

    const response = await deliver(paypalEvent('WH-PAID-1', PAID, invoice()));
    expect(response.status).toBe(200);

    const until = await boostUntil();
    expect(until).not.toBeNull();
    expect(until).toBeGreaterThanOrEqual(start + THIRTY_DAYS);
    expect(until).toBeLessThanOrEqual(Date.now() + THIRTY_DAYS);
    expect(effectiveLimits(until, new Date()).dailyCap).toBe(20_000);

    await expect(donationRows()).resolves.toMatchObject([
      { event_id: 'WH-PAID-1', tenant_id: TENANT, amount: '10.00', outcome: 'granted' },
    ]);
    await expect(auditRows()).resolves.toHaveLength(1);
  });

  it('the same event delivered twice grants one boost, answers two 200s and writes one audit row', async () => {
    stubPaypal();
    const event = paypalEvent('WH-REPLAY-1', PAID, invoice());

    expect((await deliver(event)).status).toBe(200);
    const afterFirst = await boostUntil();
    expect((await deliver(event)).status).toBe(200);
    const afterSecond = await boostUntil();

    expect(afterSecond).toBe(afterFirst);
    await expect(donationRows()).resolves.toHaveLength(1);
    await expect(auditRows()).resolves.toHaveLength(1);
  });

  it('a bad verification status is 400 and changes nothing', async () => {
    stubPaypal('FAILURE');

    const response = await deliver(paypalEvent('WH-BAD-1', PAID, invoice()));
    expect(response.status).toBe(400);

    await expect(boostUntil()).resolves.toBeNull();
    await expect(donationRows()).resolves.toEqual([]);
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('a missing signature header is 400, never calls PayPal and changes nothing', async () => {
    stubPaypal();
    const headers = { ...SIGNATURE_HEADERS };
    delete headers['paypal-cert-url'];

    const response = await deliver(paypalEvent('WH-NO-HEADER-1', PAID, invoice()), headers);
    expect(response.status).toBe(400);
    expect(paypalCalls).toEqual([]);

    await expect(boostUntil()).resolves.toBeNull();
    await expect(donationRows()).resolves.toEqual([]);
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('a partial payment is 200 with no boost and a refusal recorded', async () => {
    stubPaypal();

    const response = await deliver(paypalEvent('WH-PARTIAL-1', PAID, invoice({ paid: '5.00' })));
    expect(response.status).toBe(200);

    await expect(boostUntil()).resolves.toBeNull();
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'refused:not_fully_paid', amount: '5.00' }]);
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('an unknown tenant or an invoice naming none is 200 with the reason and no crash', async () => {
    stubPaypal();

    const unknown = await deliver(paypalEvent('WH-UNKNOWN-1', PAID, invoice({ custom_id: 'no-such-tenant' })));
    expect(unknown.status).toBe(200);

    const missing = await deliver(paypalEvent('WH-MISSING-1', PAID, invoice({ custom_id: null })));
    expect(missing.status).toBe(200);

    await expect(donationRows()).resolves.toMatchObject([
      { event_id: 'WH-MISSING-1', tenant_id: null, outcome: 'ignored:missing_tenant_reference' },
      { event_id: 'WH-UNKNOWN-1', tenant_id: null, outcome: 'refused:unknown_tenant' },
    ]);
    await expect(boostUntil()).resolves.toBeNull();
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('a refund writes an audit row and leaves boost_until identical', async () => {
    stubPaypal();
    expect((await deliver(paypalEvent('WH-GRANT-1', PAID, invoice()))).status).toBe(200);
    const beforeRefund = await boostUntil();

    const response = await deliver(paypalEvent('WH-REFUND-1', REFUNDED, invoice()));
    expect(response.status).toBe(200);

    expect(await boostUntil()).toBe(beforeRefund);
    await expect(auditRows()).resolves.toMatchObject([
      { action: 'donation_received', actor_kind: 'system' },
      { action: 'donation_refunded', actor_kind: 'system' },
    ]);
    await expect(donationRows()).resolves.toMatchObject([
      { event_id: 'WH-GRANT-1', outcome: 'granted' },
      { event_id: 'WH-REFUND-1', outcome: 'ignored:refund' },
    ]);
  });

  it('the audit row carries the system actor, event id and amount, and no library, item, key or token data', async () => {
    stubPaypal();
    await deliver(paypalEvent('WH-AUDIT-1', PAID, invoice()));

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: TENANT,
      actor_kind: 'system',
      actor_id: null,
      action: 'donation_received',
      field: 'donation',
      event_id: 'WH-AUDIT-1',
      amount: '10.00',
    });

    const stored = JSON.stringify(rows);
    expect(stored).not.toContain('zotero-key-tenant-a');
    expect(stored).not.toContain('token-tenant-a');
    expect(stored).not.toContain('INV2-TEST-0001');
  });

  it('an unexpected event type is 200, ignored and recorded', async () => {
    stubPaypal();

    const response = await deliver(paypalEvent('WH-SENT-1', 'INVOICING.INVOICE.SENT', invoice()));
    expect(response.status).toBe(200);

    await expect(boostUntil()).resolves.toBeNull();
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'ignored:unsupported_event' }]);
    await expect(auditRows()).resolves.toEqual([]);
  });

  it('verifies the parsed event through PAYPAL_API_BASE and never reaches paypal.com', async () => {
    stubPaypal();
    const event = paypalEvent('WH-VERIFY-1', PAID, invoice());

    await deliver(event);

    expect(paypalCalls.map((call) => call.url.hostname)).toEqual(['api-m.paypal.test', 'api-m.paypal.test']);
    expect(paypalCalls.map((call) => call.url.pathname)).toEqual([
      '/v1/oauth2/token',
      '/v1/notifications/verify-webhook-signature',
    ]);
    expect(paypalCalls[1]?.body).toMatchObject({
      transmission_id: 'transmission-1',
      transmission_sig: 'signature-1',
      webhook_id: 'WH-TEST-0001',
      webhook_event: event,
    });
  });
});

describe('marking the invoice paid', () => {
  async function seedInvoice(invoiceId: string): Promise<void> {
    await db()
      .prepare('INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at) VALUES (?, ?, ?, ?)')
      .bind(invoiceId, TENANT, '10.00', Date.now())
      .run();
  }

  async function statusOf(invoiceId: string): Promise<string | undefined> {
    const row = await db()
      .prepare('SELECT status FROM donation_invoices WHERE invoice_id = ?')
      .bind(invoiceId)
      .first<{ status: string }>();
    return row?.status;
  }

  it('a fully paid delivery marks its invoice paid, with the grant', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');

    expect((await deliver(paypalEvent('WH-MARK-1', PAID, invoice()))).status).toBe(200);

    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('paid');
    await expect(boostUntil()).resolves.not.toBeNull();
  });

  it('a replay of the paid delivery stays paid and grants nothing more', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');
    await deliver(paypalEvent('WH-MARK-2', PAID, invoice()));
    const once = await boostUntil();

    await deliver(paypalEvent('WH-MARK-2', PAID, invoice()));
    await deliver(paypalEvent('WH-MARK-3', PAID, invoice()));

    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('paid');
    expect(once).not.toBeNull();
    // A different event id is a different donation, so only the same-id replay is free.
    await expect(donationRows()).resolves.toHaveLength(2);
  });

  it('the paid delivery writes paid_at with the status and the currency stays USD', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');
    const before = Date.now();

    await deliver(paypalEvent('WH-PAIDAT-1', PAID, invoice()));

    const row = await db()
      .prepare('SELECT status, currency, paid_at FROM donation_invoices WHERE invoice_id = ?')
      .bind('INV2-TEST-0001')
      .first<{ status: string; currency: string; paid_at: number }>();
    expect(row).toMatchObject({ status: 'paid', currency: 'USD' });
    expect(row?.paid_at).toBeGreaterThanOrEqual(before);
    expect(row?.paid_at).toBeLessThanOrEqual(Date.now());
  });

  it('a REFUNDED delivery flips a paid row to reversed and leaves boost_until alone', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');
    await deliver(paypalEvent('WH-REV-1', PAID, invoice()));
    const boosted = await boostUntil();
    const paidAt = (await db().prepare('SELECT paid_at FROM donation_invoices').first<{ paid_at: number }>())?.paid_at;

    const response = await deliver(paypalEvent('WH-REV-2', REFUNDED, invoice()));

    expect(response.status).toBe(200);
    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('reversed');
    expect(await boostUntil()).toBe(boosted);
    const after = await db().prepare('SELECT paid_at FROM donation_invoices').first<{ paid_at: number }>();
    expect(after?.paid_at).toBe(paidAt);
    await expect(auditRows()).resolves.toMatchObject([
      { action: 'donation_received' },
      { action: 'donation_refunded', event_id: 'WH-REV-2' },
    ]);
  });

  it('a replay of the REFUNDED delivery changes nothing, and a second refund event adds no change to the row', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');
    await deliver(paypalEvent('WH-REV-3', PAID, invoice()));
    await deliver(paypalEvent('WH-REV-4', REFUNDED, invoice()));
    const boosted = await boostUntil();
    const audits = (await auditRows()).length;

    await deliver(paypalEvent('WH-REV-4', REFUNDED, invoice()));
    await deliver(paypalEvent('WH-REV-5', REFUNDED, invoice()));

    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('reversed');
    expect(await boostUntil()).toBe(boosted);
    expect((await auditRows()).length).toBe(audits + 1);
  });

  it('a partial payment, a refund and an unhandled type leave it pending', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');

    await deliver(paypalEvent('WH-NOMARK-1', PAID, invoice({ paid: '5.00' })));
    await deliver(paypalEvent('WH-NOMARK-2', REFUNDED, invoice()));
    await deliver(paypalEvent('WH-NOMARK-3', 'INVOICING.INVOICE.SENT', invoice()));

    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('pending');
  });

  it('an unknown tenant leaves it pending', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');

    await deliver(paypalEvent('WH-NOMARK-4', PAID, invoice({ custom_id: 'no-such-tenant' })));

    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('pending');
  });

  it('a paid delivery for an invoice this service never sent still grants', async () => {
    stubPaypal();

    expect((await deliver(paypalEvent('WH-MARK-4', PAID, invoice()))).status).toBe(200);

    await expect(boostUntil()).resolves.not.toBeNull();
    await expect(statusOf('INV2-TEST-0001')).resolves.toBeUndefined();
  });
});

describe('the measured delivery shape', () => {
  it('a recorded external payment (MARKED_AS_PAID) grants the boost', async () => {
    stubPaypal();
    const response = await deliver(paypalEvent('WH-MARKED-1', PAID, invoice({ status: 'MARKED_AS_PAID' })));
    expect(response.status).toBe(200);
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'granted' }]);
    await expect(boostUntil()).resolves.not.toBeNull();
  });

  it('a partially paid invoice does not grant, whatever the settled statuses allow', async () => {
    stubPaypal();
    await deliver(paypalEvent('WH-PARTIAL-2', PAID, invoice({ status: 'PARTIALLY_PAID', paid: '5.00' })));
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'refused:not_fully_paid' }]);
    await expect(boostUntil()).resolves.toBeNull();
  });

  it('an unwrapped resource is still read, so an older delivery is not refused', async () => {
    stubPaypal();
    const bare = { id: 'WH-BARE-1', create_time: '2026-12-20T10:30:45Z', event_type: PAID, resource: invoice() };
    const response = await deliver(bare);
    expect(response.status).toBe(200);
    await expect(donationRows()).resolves.toMatchObject([{ outcome: 'granted' }]);
  });
});
