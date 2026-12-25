import {
  AdmissionRepository,
  DONATION_INVOICE_TTL_MS,
  DONATION_MAX_AMOUNT,
  DONATION_MIN_AMOUNT,
  DonationInvoiceRepository,
  RATE_BURST,
  TenantsRepository,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DONATION_PENDING_LIMIT } from '../src/connect';
import worker from '../src/index';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issue #72: `POST /connect/donate`. The invoice names the session's tenant and
 * is mailed to the session's address, never to what the body says; a request
 * carrying an idempotency key that already has a row is answered from that row
 * instead of creating another (#165); and this route grants nothing, because
 * the boost still comes only from the webhook.
 *
 * PayPal is stubbed at global `fetch`. The configured base is `api-m.paypal.test`,
 * so a call the stub does not expect fails on DNS instead of reaching the real
 * API.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const LIVE_SESSION = 'live-session-id-0000000000000000';
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const DASHBOARD = 'https://dash.eisora.syn-forge.com';
const DONOR_EMAIL = 'donor@example.com';
const PAY_URL_PREFIX = 'https://www.sandbox.paypal.com/invoice/p/#';

interface PayPalCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

interface PayPalStub {
  createStatus: number;
  sendStatus: number;
  readStatus: number;
  /** Refuse any create whose payload carries a due date, answering 422. */
  refuseDueDate: boolean;
  calls: PayPalCall[];
  /** How many invoices the create endpoint has minted, so each id is distinct. */
  created: number;
}

let paypal: PayPalStub;

function defaultPayPal(): PayPalStub {
  return { createStatus: 201, sendStatus: 204, readStatus: 200, refuseDueDate: false, calls: [], created: 0 };
}

function invoiceId(call: PayPalCall): string {
  return call.path.split('/').filter(Boolean).pop() ?? '';
}

function stubPayPal(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const raw = typeof init?.body === 'string' ? init.body : null;
      const call: PayPalCall = {
        method: init?.method ?? 'GET',
        path: url.pathname,
        body: raw?.startsWith('{') ? (JSON.parse(raw) as Record<string, unknown>) : null,
      };
      paypal.calls.push(call);

      if (call.path === '/v1/oauth2/token') return Response.json({ access_token: 'test-access-token' });

      if (call.path === '/v2/invoicing/invoices' && call.method === 'POST') {
        const term = (call.body?.detail as Record<string, unknown> | undefined)?.payment_term as
          | Record<string, unknown>
          | undefined;
        if (paypal.refuseDueDate && term?.due_date !== undefined) {
          return Response.json({ name: 'INVALID_REQUEST', debug_id: 'debug-term-1' }, { status: 422 });
        }
        if (paypal.createStatus !== 201) {
          return Response.json(
            { name: 'INVALID_REQUEST', debug_id: 'debug-create-1' },
            { status: paypal.createStatus },
          );
        }
        paypal.created += 1;
        // The measured shape: a bare link object, no `links` array and no top-level `id`.
        return Response.json({
          rel: 'self',
          href: `https://api-m.paypal.test/v2/invoicing/invoices/INV2-TEST-${paypal.created}`,
        });
      }

      if (call.path === '/v1/notifications/verify-webhook-signature') {
        return Response.json({ verification_status: 'SUCCESS' });
      }

      if (call.path.endsWith('/send')) {
        if (paypal.sendStatus !== 204) {
          return Response.json(
            { name: 'INVOICE_SEND_FAILED', debug_id: 'debug-send-1' },
            { status: paypal.sendStatus },
          );
        }
        return new Response(null, { status: 204 });
      }

      if (call.path.startsWith('/v2/invoicing/invoices/') && call.method === 'GET') {
        if (paypal.readStatus !== 200) {
          return Response.json({ name: 'RESOURCE_NOT_FOUND', debug_id: 'debug-read-1' }, { status: paypal.readStatus });
        }
        return Response.json({
          id: invoiceId(call),
          detail: { metadata: { recipient_view_url: `${PAY_URL_PREFIX}${invoiceId(call)}` } },
        });
      }

      throw new Error(`unexpected PayPal request: ${call.method} ${url.href}`);
    }),
  );
}

/** `AUTH` stubbed at its RPC surface, plus a counter for "was the session read at all". */
function envFor(
  session: { accountId: number } | null,
  options: { authThrows?: boolean; sessionReads?: string[] } = {},
): Env {
  const reads = options.sessionReads ?? [];
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    AUTH: {
      validateConnectSession: async (id: string) => {
        reads.push(id);
        if (options.authThrows === true) throw new Error('AUTH is down');
        return session;
      },
    },
  } as unknown as Env;
}

function donateRequest(cookie: string | null, body: unknown, headers: Record<string, string> = {}): Request {
  const all: Record<string, string> = { 'content-type': 'application/json', ...headers };
  if (cookie !== null) all.cookie = `connect_session=${cookie}`;
  return new Request(new URL('/connect/donate', RESOURCE), {
    method: 'POST',
    headers: all,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function account(email: string | null = DONOR_EMAIL): Promise<number> {
  const created = await new TenantsRepository(db()).createAccount({
    authIssuer: 'https://accounts.google.com',
    authSubject: `donate-test-${Math.random()}`,
  });
  await new AdmissionRepository(db()).admit({ tenantId: `acct_${created.id}`, at: Date.now(), by: 'test' });
  if (email !== null) {
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind(email, created.id).run();
  }
  return created.id;
}

async function tenantOf(accountId: number): Promise<string> {
  const row = await db()
    .prepare('SELECT id FROM tenants WHERE account_id = ? ORDER BY created_at ASC, id ASC LIMIT 1')
    .bind(accountId)
    .first<{ id: string }>();
  if (row === null) throw new Error('the route did not create a tenant');
  return row.id;
}

/** The tenant row the route's own `ensureTenant` would make for this account, made before the first request. */
async function tenantFor(accountId: number): Promise<string> {
  const id = `acct_${accountId}`;
  await new TenantsRepository(db()).createTenant({ id, accountId });
  return id;
}

async function invoiceRows(): Promise<{ invoice_id: string; tenant_id: string; amount: string; status: string }[]> {
  const result = await db()
    .prepare('SELECT invoice_id, tenant_id, amount, status FROM donation_invoices ORDER BY created_at ASC')
    .all<{ invoice_id: string; tenant_id: string; amount: string; status: string }>();
  return result.results;
}

function createCalls(): PayPalCall[] {
  return paypal.calls.filter((call) => call.method === 'POST' && call.path === '/v2/invoicing/invoices');
}

/** The tenant's rate bucket balance, or null when nothing has charged it. */
async function rateTokens(tenantId: string): Promise<number | null> {
  const row = await db()
    .prepare('SELECT tokens FROM usage_rate WHERE tenant_id = ?')
    .bind(tenantId)
    .first<{ tokens: number }>();
  return row === null ? null : row.tokens;
}

/** How many places the tenant's pending set holds right now. */
async function pendingCount(tenantId: string): Promise<number> {
  const row = await db()
    .prepare("SELECT COUNT(*) AS held FROM donation_invoices WHERE tenant_id = ? AND status = 'pending'")
    .bind(tenantId)
    .first<{ held: number }>();
  return row?.held ?? 0;
}

/**
 * One press. A body that names no `idempotencyKey` gets a fresh one, which is what a real press
 * does (the dashboard mints one per press); a test that is about a retry passes its own key, and
 * a test about a malformed key passes whatever it likes, including `undefined`.
 */
async function donate(
  cookie: string | null,
  body: unknown,
  env: Env,
  headers?: Record<string, string>,
): Promise<Response> {
  const keyed =
    typeof body === 'object' && body !== null && !('idempotencyKey' in body)
      ? { ...body, idempotencyKey: crypto.randomUUID() }
      : body;
  return worker.fetch(donateRequest(cookie, keyed, headers), env, CTX);
}

/** A stored idempotency key for the tenant, by invoice id. */
async function keyOf(invoiceId: string): Promise<string | null> {
  const row = await db()
    .prepare('SELECT idempotency_key FROM donation_invoices WHERE invoice_id = ?')
    .bind(invoiceId)
    .first<{ idempotency_key: string | null }>();
  return row?.idempotency_key ?? null;
}

beforeEach(async () => {
  await resetSchema();
  paypal = defaultPayPal();
  vi.unstubAllGlobals();
  stubPayPal();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Drive the paid webhook for one of this service's invoices, the way PayPal delivers it. */
async function payInvoice(invoice: string, tenantId: string, amount: string): Promise<void> {
  const event = {
    id: `WH-PAID-${invoice}`,
    create_time: '2026-12-20T10:30:45Z',
    event_type: 'INVOICING.INVOICE.PAID',
    resource: {
      invoice: {
        id: invoice,
        status: 'PAID',
        amount: { currency_code: 'USD', value: amount },
        payments: { paid_amount: { currency_code: 'USD', value: amount } },
        detail: { currency_code: 'USD', reference: `eisora-tenant:${tenantId}` },
      },
    },
  };
  const response = await worker.fetch(
    new Request(new URL('/paypal/webhook', RESOURCE), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'paypal-transmission-id': 'transmission-1',
        'paypal-transmission-time': '2026-12-20T10:30:45Z',
        'paypal-transmission-sig': 'signature-1',
        'paypal-cert-url': 'https://api-m.paypal.test/cert.pem',
        'paypal-auth-algo': 'SHA256withRSA',
      },
      body: JSON.stringify(event),
    }),
    envFor(null),
    CTX,
  );
  expect(response.status).toBe(200);
}

describe('POST /connect/donate', () => {
  it('a paid invoice is never handed back: donating again after paying creates a new one (#164)', async () => {
    const accountId = await account();
    const env = envFor({ accountId });

    const first = (await (await donate(LIVE_SESSION, { amount: '2.00' }, env)).json()) as Record<string, unknown>;
    expect(first).toMatchObject({ invoiceId: 'INV2-TEST-1', reused: false });
    await payInvoice('INV2-TEST-1', await tenantOf(accountId), '2.00');

    const second = (await (await donate(LIVE_SESSION, { amount: '2.00' }, env)).json()) as Record<string, unknown>;

    expect(second.invoiceId).not.toBe(first.invoiceId);
    expect(second.payUrl).not.toBe(first.payUrl);
    expect(second.reused).toBe(false);
    expect((await invoiceRows()).map((row) => [row.invoice_id, row.status])).toEqual([
      ['INV2-TEST-1', 'paid'],
      ['INV2-TEST-2', 'pending'],
    ]);
  });

  it('1: one invoice, naming the session tenant and the stored address, with a pay URL', async () => {
    const accountId = await account();

    const response = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ invoiceId: 'INV2-TEST-1', amount: '25.00', status: 'pending', reused: false });
    expect(body.payUrl).toBe(`${PAY_URL_PREFIX}INV2-TEST-1`);

    const tenantId = await tenantOf(accountId);
    const [create] = createCalls();
    expect(createCalls()).toHaveLength(1);
    const payload = create?.body as {
      detail: { reference: string; memo: string };
      primary_recipients: { billing_info: { email_address: string } }[];
    };
    expect(payload.detail.reference).toBe(`eisora-tenant:${tenantId}`);
    expect(payload.detail.memo).toBe(`eisora-tenant:${tenantId}`);
    expect(payload.primary_recipients[0]?.billing_info.email_address).toBe(DONOR_EMAIL);

    expect(await invoiceRows()).toEqual([
      { invoice_id: 'INV2-TEST-1', tenant_id: tenantId, amount: '25.00', status: 'pending' },
    ]);
  });

  it('2: an email or tenant in the body is ignored, and the session decides both', async () => {
    const accountId = await account();

    const response = await donate(
      LIVE_SESSION,
      { amount: '25.00', email: 'attacker@example.com', tenant: 'tenant-elsewhere' },
      envFor({ accountId }),
    );
    expect(response.status).toBe(200);

    const [create] = createCalls();
    const sent = JSON.stringify(create?.body);
    expect(sent).toContain(`eisora-tenant:${await tenantOf(accountId)}`);
    expect(sent).toContain(DONOR_EMAIL);
    expect(sent).not.toContain('attacker@example.com');
    expect(sent).not.toContain('tenant-elsewhere');
  });

  it('3: no session is 401 and reaches PayPal not at all; a failing AUTH is 503', async () => {
    const accountId = await account();
    const reads: string[] = [];

    const anonymous = await donate(LIVE_SESSION, { amount: '25.00' }, envFor(null, { sessionReads: reads }));
    expect(anonymous.status).toBe(401);
    expect(paypal.calls).toEqual([]);
    expect(reads).toEqual([LIVE_SESSION]);

    const unavailable = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }, { authThrows: true }));
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('retry-after')).toBe('5');
    expect(paypal.calls).toEqual([]);
  });

  it('4: the amount is a bounded plain decimal, compared as integers', async () => {
    const accountId = await account();
    expect([DONATION_MIN_AMOUNT, DONATION_MAX_AMOUNT]).toEqual(['1.25', '500.00']);

    const env = envFor({ accountId });
    // The floor itself is accepted: the comparison is `minor >= floor`, and a person giving the
    // least allowed must not be refused a cent short of it.
    for (const amount of ['1.25', '25.00']) {
      const before = (await invoiceRows()).length;
      const response = await donate(LIVE_SESSION, { amount }, env);
      expect(response.status, amount).toBe(200);
      expect((await invoiceRows()).length, amount).toBe(before + 1);
    }

    for (const amount of ['1.24', '500.01', '10.999', '1e3', '-5', 25]) {
      const before = (await invoiceRows()).length;
      const response = await donate(LIVE_SESSION, { amount }, env);
      const label = JSON.stringify(amount);
      expect(response.status, label).toBe(422);
      const body = (await response.json()) as Record<string, unknown>;
      expect(typeof body.error, label).toBe('string');
      expect((await invoiceRows()).length, label).toBe(before);
    }
  });

  it('5: the same key twice is one row, one create and one payUrl, and the second says reused', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();

    const first = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    const callsAfterFirst = paypal.calls.length;
    const second = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(createCalls()).toHaveLength(1);
    // The resume reads the invoice back and nothing else: no token for a create, no second send.
    expect(
      paypal.calls.slice(callsAfterFirst).every((call) => call.method === 'GET' || call.path === '/v1/oauth2/token'),
    ).toBe(true);
    expect(paypal.calls.filter((call) => call.path.endsWith('/send'))).toHaveLength(1);

    const firstBody = (await first.json()) as Record<string, unknown>;
    const secondBody = (await second.json()) as Record<string, unknown>;
    expect(firstBody).toEqual({
      invoiceId: 'INV2-TEST-1',
      amount: '25.00',
      payUrl: `${PAY_URL_PREFIX}INV2-TEST-1`,
      status: 'pending',
      reused: false,
    });
    expect(secondBody).toEqual({ ...firstBody, reused: true });
    expect(await invoiceRows()).toHaveLength(1);
    expect(await keyOf('INV2-TEST-1')).toBe(idempotencyKey);
  });

  it('5a: retries of a pending intent are answered from the stored payer URL, not one PayPal read each (#387)', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();

    const first = (await (await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env)).json()) as Record<
      string,
      unknown
    >;
    const readsAfterFirst = paypal.calls.filter((call) => call.method === 'GET').length;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const retry = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ ...first, reused: true });
    }
    expect(paypal.calls.filter((call) => call.method === 'GET')).toHaveLength(readsAfterFirst);
    expect(createCalls()).toHaveLength(1);
  });

  it('5b: a retried intent that carries another amount is still the stored invoice, at the stored amount', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();
    await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);

    const retry = (await (await donate(LIVE_SESSION, { amount: '40.00', idempotencyKey }, env)).json()) as Record<
      string,
      unknown
    >;

    expect(retry).toMatchObject({ invoiceId: 'INV2-TEST-1', amount: '25.00', status: 'pending', reused: true });
    expect(createCalls()).toHaveLength(1);
    expect(await invoiceRows()).toHaveLength(1);
  });

  it('5c: two different keys are two rows and two invoices', async () => {
    const accountId = await account();
    const env = envFor({ accountId });

    const first = (await (
      await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey: crypto.randomUUID() }, env)
    ).json()) as Record<string, unknown>;
    const second = (await (
      await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey: crypto.randomUUID() }, env)
    ).json()) as Record<string, unknown>;

    expect(first.invoiceId).toBe('INV2-TEST-1');
    expect(second.invoiceId).toBe('INV2-TEST-2');
    expect(second.reused).toBe(false);
    expect(createCalls()).toHaveLength(2);
    expect(await invoiceRows()).toHaveLength(2);
  });

  it('5d: a second deliberate donation of the same amount, at once, with a fresh key, is never suppressed (#165)', async () => {
    const accountId = await account();
    const env = envFor({ accountId });

    const first = (await (await donate(LIVE_SESSION, { amount: '10.00' }, env)).json()) as Record<string, unknown>;
    const second = await donate(LIVE_SESSION, { amount: '10.00' }, env);

    expect(second.status).toBe(200);
    const body = (await second.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ invoiceId: 'INV2-TEST-2', amount: '10.00', status: 'pending', reused: false });
    expect(body.payUrl).not.toBe(first.payUrl);
    expect(await invoiceRows()).toHaveLength(2);
  });

  it('5e: a key that names a PAID invoice answers it paid and reused, with no payUrl and no PayPal read', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();
    await donate(LIVE_SESSION, { amount: '2.00', idempotencyKey }, env);
    await payInvoice('INV2-TEST-1', await tenantOf(accountId), '2.00');
    const calls = paypal.calls.length;

    const retry = await donate(LIVE_SESSION, { amount: '2.00', idempotencyKey }, env);

    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ invoiceId: 'INV2-TEST-1', amount: '2.00', status: 'paid', reused: true });
    expect(paypal.calls.length).toBe(calls);
    expect(await invoiceRows()).toHaveLength(1);
  });

  it('5f: a reversed and a cancelled intent answer their status with no payUrl', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const keys = [crypto.randomUUID(), crypto.randomUUID()];
    await donate(LIVE_SESSION, { amount: '2.00', idempotencyKey: keys[0] }, env);
    await donate(LIVE_SESSION, { amount: '3.00', idempotencyKey: keys[1] }, env);
    await db()
      .prepare("UPDATE donation_invoices SET status = 'reversed', paid_at = 1 WHERE invoice_id = 'INV2-TEST-1'")
      .run();
    await db().prepare("UPDATE donation_invoices SET status = 'cancelled' WHERE invoice_id = 'INV2-TEST-2'").run();

    const reversed = await donate(LIVE_SESSION, { amount: '9.00', idempotencyKey: keys[0] }, env);
    const cancelled = await donate(LIVE_SESSION, { amount: '9.00', idempotencyKey: keys[1] }, env);

    expect(await reversed.json()).toEqual({
      invoiceId: 'INV2-TEST-1',
      amount: '2.00',
      status: 'reversed',
      reused: true,
    });
    expect(await cancelled.json()).toEqual({
      invoiceId: 'INV2-TEST-2',
      amount: '3.00',
      status: 'cancelled',
      reused: true,
    });
  });

  it('5g: the same key from another tenant is another intent', async () => {
    const idempotencyKey = crypto.randomUUID();
    const first = await account();
    const second = await account();

    await donate(LIVE_SESSION, { amount: '5.00', idempotencyKey }, envFor({ accountId: first }));
    const other = (await (
      await donate(LIVE_SESSION, { amount: '5.00', idempotencyKey }, envFor({ accountId: second }))
    ).json()) as Record<string, unknown>;

    expect(other).toMatchObject({ invoiceId: 'INV2-TEST-2', reused: false });
    expect(await invoiceRows()).toHaveLength(2);
  });

  it('5h: a malformed or missing key is 422 naming the field, stores nothing and never reaches PayPal', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const upper = crypto.randomUUID().toUpperCase();

    for (const idempotencyKey of [undefined, null, '', 'not-a-uuid', upper, `${crypto.randomUUID()}0`, 7, {}]) {
      const response = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
      const label = JSON.stringify(idempotencyKey) ?? 'undefined';
      expect(response.status, label).toBe(422);
      const text = await response.text();
      expect(text, label).toContain('idempotencyKey');
      if (typeof idempotencyKey === 'string' && idempotencyKey !== '')
        expect(text, label).not.toContain(idempotencyKey);
    }
    // A body with no key at all, not even an undefined one.
    const bare = await worker.fetch(donateRequest(LIVE_SESSION, { amount: '25.00' }), env, CTX);
    expect(bare.status).toBe(422);

    expect(await invoiceRows()).toEqual([]);
    expect(paypal.calls).toEqual([]);
  });

  it('5i: the key is never logged and never in a response body', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();
    paypal.readStatus = 500;

    const failed = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    paypal.readStatus = 200;
    const resumed = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);

    expect(await failed.text()).not.toContain(idempotencyKey);
    expect(await resumed.text()).not.toContain(idempotencyKey);
    expect(JSON.stringify([...log.mock.calls, ...info.mock.calls])).not.toContain(idempotencyKey);
    log.mockRestore();
    info.mockRestore();
  });

  it('5j: two simultaneous requests with one key are one row and one create, and never a 500', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();

    const [a, b] = await Promise.all([
      donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env),
      donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env),
    ]);

    expect([a.status, b.status].every((status) => status === 200 || status === 429)).toBe(true);
    expect([a.status, b.status]).toContain(200);
    for (const response of [a, b]) {
      if (response.status === 429) expect(response.headers.get('retry-after')).toBe('2');
    }
    expect(createCalls()).toHaveLength(1);
    expect(await invoiceRows()).toHaveLength(1);
  });

  it('5k: a loser of the race answers the winner’s invoice, found by the one read after an empty insert', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const tenantId = await tenantFor(accountId);
    const idempotencyKey = crypto.randomUUID();
    const now = Date.now();
    // The winner: a finalized row for this intent, written after the loser's own fast-path read.
    await db()
      .prepare(
        "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, expires_at, idempotency_key) VALUES ('INV2-WINNER', ?, '25.00', 'USD', ?, ?, ?)",
      )
      .bind(tenantId, now, now + DONATION_INVOICE_TTL_MS, idempotencyKey)
      .run();
    const real = DonationInvoiceRepository.prototype.forIntent;
    let reads = 0;
    const spy = vi.spyOn(DonationInvoiceRepository.prototype, 'forIntent').mockImplementation(function (
      this: DonationInvoiceRepository,
      ...args
    ) {
      reads += 1;
      // The fast-path read misses (the race: the winner had not written yet); every later read is real.
      return reads === 1 ? Promise.resolve(null) : real.apply(this, args);
    });

    const response = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    spy.mockRestore();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      invoiceId: 'INV2-WINNER',
      amount: '25.00',
      payUrl: `${PAY_URL_PREFIX}INV2-WINNER`,
      status: 'pending',
      reused: true,
    });
    expect(createCalls()).toHaveLength(0);
    expect(await invoiceRows()).toHaveLength(1);
  });

  it('5l: at the cap, a FRESH key is the cap refusal with its Retry-After, never a reused invoice', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const tenantId = await tenantFor(accountId);
    const keys: string[] = [];
    for (const amount of ['2.00', '3.00', '4.00', '5.00', '6.00']) {
      const idempotencyKey = crypto.randomUUID();
      keys.push(idempotencyKey);
      expect((await donate(LIVE_SESSION, { amount, idempotencyKey }, env)).status, amount).toBe(200);
    }
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT);
    const calls = paypal.calls.length;

    const refused = await donate(LIVE_SESSION, { amount: '7.00', idempotencyKey: crypto.randomUUID() }, env);

    expect(refused.status).toBe(429);
    const body = (await refused.json()) as Record<string, unknown>;
    expect(body.error).toEqual(expect.stringContaining('unpaid donation invoices'));
    expect(body).not.toHaveProperty('reused');
    expect(body).not.toHaveProperty('invoiceId');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(2);
    expect(paypal.calls).toHaveLength(calls);
    expect(await invoiceRows()).toHaveLength(DONATION_PENDING_LIMIT);

    // The existing intents still resume at the cap: a resume takes no place.
    const resumed = (await (
      await donate(LIVE_SESSION, { amount: '2.00', idempotencyKey: keys[0] }, env)
    ).json()) as Record<string, unknown>;
    expect(resumed).toMatchObject({ invoiceId: 'INV2-TEST-1', reused: true });
  });

  it('5m: a resume takes no place: with the pending set full but one, resuming then creating a new intent still succeeds', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const tenantId = await tenantFor(accountId);
    const keys: string[] = [];
    for (const amount of ['2.00', '3.00', '4.00', '5.00']) {
      const idempotencyKey = crypto.randomUUID();
      keys.push(idempotencyKey);
      await donate(LIVE_SESSION, { amount, idempotencyKey }, env);
    }
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT - 1);

    const resumed = (await (
      await donate(LIVE_SESSION, { amount: '2.00', idempotencyKey: keys[0] }, env)
    ).json()) as Record<string, unknown>;
    expect(resumed.reused).toBe(true);
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT - 1);

    const fresh = await donate(LIVE_SESSION, { amount: '6.00', idempotencyKey: crypto.randomUUID() }, env);
    expect(fresh.status).toBe(200);
    expect(((await fresh.json()) as Record<string, unknown>).reused).toBe(false);
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT);
  });

  it('5n: a failed attempt frees its key, so the same intent may be tried again', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();
    paypal.sendStatus = 500;

    const failed = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    expect(failed.status).toBe(502);
    expect(await invoiceRows()).toEqual([]);

    paypal.sendStatus = 204;
    const again = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ reused: false });
    expect(await invoiceRows()).toHaveLength(1);
    expect(await keyOf('INV2-TEST-2')).toBe(idempotencyKey);
  });

  it('5o: a key that names a lapsed invoice closes it and answers cancelled, with no payUrl (#243)', async () => {
    // The sweep runs on its own cron, so between an invoice lapsing and the next sweep the row is still
    // pending while PayPal has already stopped taking money for it. A retry must not hand that payer URL
    // back: it closes the row with the sweep's own statement and answers what the invoice now is.
    const accountId = await account();
    const env = envFor({ accountId });
    const idempotencyKey = crypto.randomUUID();
    await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);
    const callsAfterCreate = paypal.calls.length;
    await db().prepare('UPDATE donation_invoices SET expires_at = ? WHERE invoice_id = ?').bind(1, 'INV2-TEST-1').run();

    const retry = await donate(LIVE_SESSION, { amount: '25.00', idempotencyKey }, env);

    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({
      invoiceId: 'INV2-TEST-1',
      amount: '25.00',
      status: 'cancelled',
      reused: true,
    });
    // Nothing was asked of PayPal: a lapsed invoice has no payer URL worth reading.
    expect(paypal.calls.slice(callsAfterCreate)).toEqual([]);
    const stored = await db()
      .prepare('SELECT status FROM donation_invoices WHERE invoice_id = ?')
      .bind('INV2-TEST-1')
      .first<{ status: string }>();
    expect(stored).toEqual({ status: 'cancelled' });
  });

  it('6: a foreign Origin is 403 before the session is read', async () => {
    const accountId = await account();
    const reads: string[] = [];

    const response = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }, { sessionReads: reads }), {
      origin: 'https://evil.example',
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(reads).toEqual([]);
    expect(paypal.calls).toEqual([]);
  });

  it('7: a PayPal failure is 502 and stores no row', async () => {
    const accountId = await account();
    paypal.createStatus = 500;

    const response = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'paypal_unavailable' });
    expect(await invoiceRows()).toEqual([]);
  });

  it('8: the row is written only after the send is confirmed', async () => {
    const accountId = await account();
    paypal.sendStatus = 500;

    const failed = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }));
    expect(failed.status).toBe(502);
    expect(await invoiceRows()).toEqual([]);
    expect(createCalls()).toHaveLength(1);
    expect(paypal.calls.some((call) => call.path.endsWith('/send'))).toBe(true);

    paypal.sendStatus = 204;
    const sent = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }));
    expect(sent.status).toBe(200);
    expect(await invoiceRows()).toHaveLength(1);
    expect(createCalls()).toHaveLength(2);
  });

  it('9: a new invoice is charged once against the tenant bucket; a resume is charged nothing (#206)', async () => {
    const accountId = await account();
    const env = envFor({ accountId });
    const tenantId = await tenantFor(accountId);
    expect(await rateTokens(tenantId)).toBeNull();

    const idempotencyKey = crypto.randomUUID();
    const first = await donate(LIVE_SESSION, { amount: '3.00', idempotencyKey }, env);
    expect(first.status).toBe(200);
    const charged = await rateTokens(tenantId);
    expect(charged).toBe(RATE_BURST - 1);

    // A double-click carries the same key, reads the same invoice back, and
    // the bucket is not touched: the charge is for a create, not for a request.
    const resumed = (await (await donate(LIVE_SESSION, { amount: '3.00', idempotencyKey }, env)).json()) as Record<
      string,
      unknown
    >;
    expect(resumed).toMatchObject({ invoiceId: 'INV2-TEST-1', reused: true });
    expect(await rateTokens(tenantId)).toBe(charged);

    // A new intent is a different invoice, so it is a second create and a
    // second charge — one token, not a burst.
    const different = (await (await donate(LIVE_SESSION, { amount: '4.00' }, env)).json()) as Record<string, unknown>;
    expect(different.reused).toBe(false);
    const after = await rateTokens(tenantId);
    expect(after).not.toBeNull();
    expect(after ?? 0).toBeLessThan(charged ?? 0);
    expect(after ?? 0).toBeGreaterThan((charged ?? 0) - 2);
    expect(createCalls()).toHaveLength(2);
  });

  it('10: a tenant holding the pending limit is refused before PayPal sees a create (#206)', async () => {
    expect(DONATION_PENDING_LIMIT).toBe(5);
    const accountId = await account();
    const env = envFor({ accountId });
    const tenantId = await tenantFor(accountId);

    const amounts = ['2.00', '3.00', '4.00', '5.00', '6.00'];
    expect(amounts).toHaveLength(DONATION_PENDING_LIMIT);
    for (const amount of amounts) {
      expect((await donate(LIVE_SESSION, { amount }, env)).status, amount).toBe(200);
    }
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT);

    const calls = paypal.calls.length;
    const refused = await donate(LIVE_SESSION, { amount: '7.00' }, env);

    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining('unpaid donation invoices') });
    // The wait is the soonest the oldest place lapses, and it is a real number of
    // seconds, not a fixed one: the refusal comes from the row, not from a guess.
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    // Nothing reached PayPal and the refusal reserved no place of its own.
    expect(paypal.calls).toHaveLength(calls);
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT);
    expect(await invoiceRows()).toHaveLength(DONATION_PENDING_LIMIT);

    // Paying one frees its place at once, which is what the refusal's sentence says.
    await payInvoice('INV2-TEST-1', tenantId, '2.00');
    const afterPaying = await donate(LIVE_SESSION, { amount: '7.00' }, env);
    expect(afterPaying.status).toBe(200);
    expect(await pendingCount(tenantId)).toBe(DONATION_PENDING_LIMIT);
  });

  it('11: a request that arrives while its invoice is being created is told to wait, not given a second one', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);
    const now = Date.now();
    const idempotencyKey = crypto.randomUUID();
    // The row a first request leaves behind between reserving a place and PayPal
    // naming the invoice: a place held, no id to read back yet.
    await db()
      .prepare(
        "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, expires_at, idempotency_key) VALUES ('reserve:in-flight', ?, '9.00', 'USD', ?, ?, ?)",
      )
      .bind(tenantId, now, now + DONATION_INVOICE_TTL_MS, idempotencyKey)
      .run();

    const response = await donate(LIVE_SESSION, { amount: '9.00', idempotencyKey }, envFor({ accountId }));

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(createCalls()).toHaveLength(0);
    // The second click is free, like any resume, and it did not take the first
    // request's place.
    expect(await rateTokens(tenantId)).toBeNull();
    expect(await pendingCount(tenantId)).toBe(1);
  });
});

// The dashboard's own origin is the one CORS allow-list; a request from it is answered like a same-origin one.
it('accepts the dashboard origin', async () => {
  const accountId = await account();
  const response = await donate(LIVE_SESSION, { amount: '25.00' }, envFor({ accountId }), { origin: DASHBOARD });
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
});

function paymentTerm(call: PayPalCall | undefined): unknown {
  return (call?.body?.detail as Record<string, unknown> | undefined)?.payment_term;
}

describe('invoice expiry on the donate route (#182)', () => {
  it('stores a 24-hour expiry and sends the same deadline to PayPal as a due date', async () => {
    const accountId = await account();
    const before = Date.now();
    const response = await donate(LIVE_SESSION, { amount: '4.00' }, envFor({ accountId }));
    expect(response.status).toBe(200);

    const row = await db()
      .prepare('SELECT created_at, expires_at FROM donation_invoices')
      .first<{ created_at: number; expires_at: number }>();
    expect(row?.expires_at).toBe((row?.created_at ?? 0) + DONATION_INVOICE_TTL_MS);
    expect(row?.created_at).toBeGreaterThanOrEqual(before);

    const term = paymentTerm(createCalls()[0]);
    expect(term).toEqual({
      term_type: 'DUE_ON_DATE_SPECIFIED',
      due_date: new Date(row?.expires_at ?? 0).toISOString().slice(0, 10),
    });
  });

  it('PayPal refusing the due date is logged and the invoice is still created and sent', async () => {
    paypal.refuseDueDate = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const accountId = await account();

    const response = await donate(LIVE_SESSION, { amount: '4.00' }, envFor({ accountId }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ invoiceId: 'INV2-TEST-1', reused: false });
    expect(createCalls()).toHaveLength(2);
    expect(paymentTerm(createCalls()[1])).toEqual({
      term_type: 'DUE_ON_RECEIPT',
    });
    expect(paypal.calls.some((call) => call.path.endsWith('/send'))).toBe(true);
    expect(await invoiceRows()).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('refused the due date'), 422, 'debug-term-1');
    log.mockRestore();
  });
});
