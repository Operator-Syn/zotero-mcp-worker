import { DonationRepository, effectiveLimits, TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_EVENT_BYTES, resetVerificationGuards } from '../src/donations';
import worker from '../src/index';
import { forgetAccessToken } from '../src/paypal';
import { db, resetSchema, seed, TEST_ENV, tenantA } from './helpers/isolation';

/**
 * Issue #64: `POST /paypal/webhook`. Every delivery is verified by postback
 * before the body is used, the donation record makes a replay free, only a
 * fully paid invoice grants, and every handled event answers `200`. PayPal is
 * stubbed at the global fetch: the configured base is a test host, so a missed
 * stub fails on DNS instead of reaching the real API.
 *
 * Issue #207: the same route is unauthenticated until the signature check, so
 * it refuses a body above `MAX_EVENT_BYTES` before reading it, and it spends
 * the access token `paypal.ts` caches rather than minting one per delivery.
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

interface PaypalStubOptions {
  /** The lifetime the token answer declares, in seconds; PayPal sends ~32400. */
  expiresIn?: number;
}

function stubPaypal(status: 'SUCCESS' | 'FAILURE' = 'SUCCESS', options: PaypalStubOptions = {}): void {
  paypalCalls = [];
  const expiresIn = options.expiresIn ?? 3600;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const raw = typeof init?.body === 'string' ? init.body : null;
      paypalCalls.push({
        url,
        body: raw?.startsWith('{') === true ? (JSON.parse(raw as string) as Record<string, unknown>) : null,
      });
      if (url.pathname === '/v1/oauth2/token') {
        return Response.json({ access_token: 'test-access-token', expires_in: expiresIn });
      }
      if (url.pathname === '/v1/notifications/verify-webhook-signature') {
        return Response.json({ verification_status: status });
      }
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
}

/** How many times a client-credentials token was minted. */
function tokenMints(): number {
  return paypalCalls.filter((call) => call.url.pathname === '/v1/oauth2/token').length;
}

/** How many deliveries reached the verification postback. */
function verifications(): number {
  return paypalCalls.filter((call) => call.url.pathname === '/v1/notifications/verify-webhook-signature').length;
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
  vi.restoreAllMocks();
  // The token cache is module scope, so each case starts cold; otherwise a
  // mint from an earlier case would decide what this one observes.
  forgetAccessToken(envFor());
  resetVerificationGuards();
  await seed(tenantA());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

/**
 * Issue #207: the route is unauthenticated until the signature check, so both
 * costs it pays before that check are capped — the bytes it buffers, and the
 * mints it can be made to spend.
 */
describe('what an unauthenticated delivery may cost (#207)', () => {
  /** A request whose body is a stream, so what the sender declares and what it
   *  actually sends can be set apart. */
  function streamed(body: ReadableStream<Uint8Array>, headers: Record<string, string>): Request {
    return new Request(new URL('/paypal/webhook', String(TEST_ENV.MCP_RESOURCE)), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...SIGNATURE_HEADERS, ...headers },
      body,
    });
  }

  /** Ten 8 KiB chunks of `x`: a body that really is over the cap. */
  function oversizedStream(): ReadableStream<Uint8Array> {
    const chunk = new Uint8Array(8 * 1024).fill(0x78);
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 10) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
  }

  /**
   * A body that never delivers anything. A stream is pulled once as it starts,
   * so a byte counter proves nothing; a source that never resolves does: if the
   * route consumed this body the delivery would hang, and only a refusal that
   * happens before the read can answer.
   */
  function silentStream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
    });
  }

  it('refuses a declared oversized body without reading it and never calls PayPal', async () => {
    stubPaypal();
    const request = streamed(silentStream(), {});
    // Set after construction: the constructor derives `Content-Length` from the
    // body and would drop a declared one, and the length is the sender's word
    // that this case is about.
    request.headers.set('content-length', String(MAX_EVENT_BYTES + 1));
    expect(request.headers.get('content-length')).toBe(String(MAX_EVENT_BYTES + 1));

    const response = await worker.fetch(request, envFor(), CTX);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'body_too_large' });
    // Answering at all is the proof: the source above never delivers a byte, so
    // a route that read this body would still be waiting.
    expect(paypalCalls).toEqual([]);
    await expect(donationRows()).resolves.toEqual([]);
  });

  it('refuses a body that declares no length once the bytes pass the cap, and never calls PayPal', async () => {
    stubPaypal();
    const request = streamed(oversizedStream(), {});
    // No length to check, so only the reader can refuse this one.
    expect(request.headers.get('content-length')).toBeNull();

    const response = await worker.fetch(request, envFor(), CTX);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'body_too_large' });
    expect(paypalCalls).toEqual([]);
    await expect(donationRows()).resolves.toEqual([]);
  });

  it('a body exactly at the cap is still read, verified and granted', async () => {
    stubPaypal();
    const event = paypalEvent('WH-AT-CAP-1', PAID, invoice());
    // JSON allows trailing whitespace, so this is the same event at exactly the limit.
    const body = JSON.stringify(event).padEnd(MAX_EVENT_BYTES, ' ');
    const request = new Request(new URL('/paypal/webhook', String(TEST_ENV.MCP_RESOURCE)), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...SIGNATURE_HEADERS },
      body,
    });
    // The constructor sends no `Content-Length` of its own, and the boundary is
    // the declared length: a cap that refused `== MAX_EVENT_BYTES` would refuse
    // this delivery.
    request.headers.set('content-length', String(MAX_EVENT_BYTES));
    expect(request.headers.get('content-length')).toBe(String(MAX_EVENT_BYTES));

    const response = await worker.fetch(request, envFor(), CTX);

    expect(response.status).toBe(200);
    await expect(donationRows()).resolves.toMatchObject([{ event_id: 'WH-AT-CAP-1', outcome: 'granted' }]);
    await expect(boostUntil()).resolves.not.toBeNull();
  });

  it('two deliveries in a row mint the PayPal token once', async () => {
    stubPaypal();

    expect((await deliver(paypalEvent('WH-CACHE-1', PAID, invoice()))).status).toBe(200);
    expect((await deliver(paypalEvent('WH-CACHE-2', PAID, invoice()))).status).toBe(200);

    expect(verifications()).toBe(2);
    expect(tokenMints()).toBe(1);
  });

  it('a cached token that has reached its lifetime is minted again, never reused', async () => {
    stubPaypal('SUCCESS', { expiresIn: 3600 });
    const issued = Date.UTC(2026, 11, 20, 12, 0, 0);
    const now = vi.spyOn(Date, 'now').mockReturnValue(issued);

    expect((await deliver(paypalEvent('WH-AGE-1', PAID, invoice()))).status).toBe(200);
    expect(tokenMints()).toBe(1);

    now.mockReturnValue(issued + 3_600_000);
    expect((await deliver(paypalEvent('WH-AGE-2', PAID, invoice()))).status).toBe(200);
    expect(tokenMints()).toBe(2);
  });

  it('a verification failure still answers 400 while a token is cached', async () => {
    stubPaypal('FAILURE');

    const first = await deliver(paypalEvent('WH-FAIL-1', PAID, invoice()));
    const second = await deliver(paypalEvent('WH-FAIL-2', PAID, invoice()));

    expect([first.status, second.status]).toEqual([400, 400]);
    expect(tokenMints()).toBe(1);
    await expect(boostUntil()).resolves.toBeNull();
    await expect(donationRows()).resolves.toEqual([]);
  });
});

describe('one invoice, one grant; recovery; fan-out (#383 #384 #385 #386)', () => {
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

  it('a PAID delivered after the refund of the same pending invoice grants nothing (#383)', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');

    expect((await deliver(paypalEvent('WH-RBP-1', REFUNDED, invoice()))).status).toBe(200);
    expect((await deliver(paypalEvent('WH-RBP-2', PAID, invoice()))).status).toBe(200);

    await expect(boostUntil()).resolves.toBeNull();
    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('pending');
    await expect(donationRows()).resolves.toMatchObject([
      { event_id: 'WH-RBP-1', outcome: 'ignored:refund_before_paid:INV2-TEST-0001' },
      { event_id: 'WH-RBP-2', outcome: 'refused:invoice_reversed' },
    ]);
  });

  it('a second PAID event id for one invoice extends the boost once (#384)', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');

    await deliver(paypalEvent('WH-ONCE-1', PAID, invoice()));
    const once = await boostUntil();
    expect((await deliver(paypalEvent('WH-ONCE-2', PAID, invoice()))).status).toBe(200);

    expect(await boostUntil()).toBe(once);
    await expect(donationRows()).resolves.toMatchObject([
      { event_id: 'WH-ONCE-1', outcome: 'granted' },
      { event_id: 'WH-ONCE-2', outcome: 'ignored:invoice_paid' },
    ]);
    expect((await auditRows()).filter((row) => row.action === 'donation_received')).toHaveLength(1);
  });

  it('a claim abandoned without an outcome is re-driven once its lease lapses (#385)', async () => {
    stubPaypal();
    await seedInvoice('INV2-TEST-0001');
    await db()
      .prepare(
        'INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind('WH-CRASH-1', PAID, TENANT, '10.00', Date.now() - 10 * 60_000)
      .run();

    expect((await deliver(paypalEvent('WH-CRASH-1', PAID, invoice()))).status).toBe(200);

    await expect(boostUntil()).resolves.not.toBeNull();
    await expect(statusOf('INV2-TEST-0001')).resolves.toBe('paid');
    await expect(donationRows()).resolves.toMatchObject([{ event_id: 'WH-CRASH-1', outcome: 'granted' }]);

    const boosted = await boostUntil();
    await deliver(paypalEvent('WH-CRASH-1', PAID, invoice()));
    expect(await boostUntil()).toBe(boosted);
  });

  it('a claim still inside its lease is not taken over (#385)', async () => {
    stubPaypal();
    await db()
      .prepare(
        'INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind('WH-LIVE-1', PAID, TENANT, '10.00', Date.now())
      .run();

    expect((await deliver(paypalEvent('WH-LIVE-1', PAID, invoice()))).status).toBe(200);

    await expect(boostUntil()).resolves.toBeNull();
  });

  it('an identical replay is verified once, not once per request (#386)', async () => {
    stubPaypal();
    const event = paypalEvent('WH-FAN-1', PAID, invoice());

    for (let i = 0; i < 6; i += 1) expect((await deliver(event)).status).toBe(200);

    expect(verifications()).toBe(1);
  });

  it('a body that differs under the same signature headers is verified on its own (#386)', async () => {
    stubPaypal();
    await deliver(paypalEvent('WH-FAN-2', PAID, invoice()));
    await deliver(paypalEvent('WH-FAN-3', PAID, invoice({ total: '11.00' })));

    expect(verifications()).toBe(2);
  });

  it('verification postbacks are budgeted per client and answered 429 over it (#386)', async () => {
    stubPaypal('FAILURE');
    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const request = webhookRequest(paypalEvent(`WH-BOGUS-${i}`, PAID, invoice()));
      request.headers.set('cf-connecting-ip', '203.0.113.9');
      statuses.push((await worker.fetch(request, envFor(), CTX)).status);
    }

    expect(verifications()).toBe(20);
    expect(statuses.filter((status) => status === 429)).toHaveLength(5);
    expect(statuses.filter((status) => status === 400)).toHaveLength(20);
  });

  it('a transmission time that does not parse or lies in the future is refused before the postback (#386)', async () => {
    stubPaypal();
    const future = new Date(Date.now() + 3 * DAY).toISOString();

    const garbage = await deliver(paypalEvent('WH-TIME-1', PAID, invoice()), {
      ...SIGNATURE_HEADERS,
      'paypal-transmission-time': 'yesterday',
    });
    const ahead = await deliver(paypalEvent('WH-TIME-2', PAID, invoice()), {
      ...SIGNATURE_HEADERS,
      'paypal-transmission-time': future,
    });

    expect([garbage.status, ahead.status]).toEqual([400, 400]);
    expect(verifications()).toBe(0);
  });

  it('an old transmission time is still verified: PayPal retries for three days (#386)', async () => {
    stubPaypal();

    const response = await deliver(paypalEvent('WH-TIME-3', PAID, invoice()), {
      ...SIGNATURE_HEADERS,
      'paypal-transmission-time': new Date(Date.now() - 2 * DAY).toISOString(),
    });

    expect(response.status).toBe(200);
    expect(verifications()).toBe(1);
  });
});

describe('review fixes on #396', () => {
  it('a throttled address does not spend the shared verification budget (D1)', async () => {
    stubPaypal('FAILURE');
    const statuses = new Map<string, number[]>();
    async function send(ip: string, n: number): Promise<void> {
      const request = webhookRequest(paypalEvent(`WH-${ip}-${n}`, PAID, invoice()));
      request.headers.set('cf-connecting-ip', ip);
      const list = statuses.get(ip) ?? [];
      list.push((await worker.fetch(request, envFor(), CTX)).status);
      statuses.set(ip, list);
    }
    for (let n = 0; n < 40; n += 1) await send('203.0.113.1', n);
    for (const ip of ['203.0.113.2', '203.0.113.3']) for (let n = 0; n < 20; n += 1) await send(ip, n);

    expect(statuses.get('203.0.113.1')?.filter((status) => status === 429)).toHaveLength(20);
    expect(statuses.get('203.0.113.2')?.every((status) => status === 400)).toBe(true);
    expect(statuses.get('203.0.113.3')?.every((status) => status === 400)).toBe(true);
    expect(verifications()).toBe(60);
  });

  it('a PAID batch that read the invoice before the refund fact landed cannot grant (D2)', async () => {
    stubPaypal();
    await db()
      .prepare('INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at) VALUES (?, ?, ?, ?)')
      .bind('INV2-TEST-0001', TENANT, '10.00', Date.now())
      .run();
    const donations = new DonationRepository(db());
    const now = Date.now();
    await donations.claim('WH-WIN-1', { eventType: REFUNDED, tenantId: TENANT, amount: '10.00', receivedAt: now });
    await db().batch([donations.reversalFactStatement('WH-WIN-1', TENANT, 'INV2-TEST-0001')]);

    // The PAID delivery's decision was made before the fact existed; only its batch is left to run.
    const result = await donations.claimAndGrant(
      'WH-WIN-2',
      { eventType: PAID, tenantId: TENANT, amount: '10.00', receivedAt: now },
      'INV2-TEST-0001',
    );

    expect(result.granted).toBe(false);
    await expect(boostUntil()).resolves.toBeNull();
    const row = await db().prepare('SELECT status FROM donation_invoices').first<{ status: string }>();
    expect(row?.status).toBe('pending');
  });
});
