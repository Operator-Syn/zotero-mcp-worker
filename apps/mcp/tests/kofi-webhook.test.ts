import { deriveKofiDonationCode } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import { MAX_EVENT_BYTES } from '../src/donations';
import worker from '../src/index';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issues #278 and #288: `POST /kofi/webhook`. Ko-fi's delivery is one form field holding JSON,
 * authenticated by a static token in that JSON. The route only records the payment: no code is minted,
 * no mail is sent, no outbound fetch happens at all. Any `fetch` call is recorded and throws, so an
 * unexpected upstream request fails the test by throwing.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const TOKEN = 'kofi-verification-token-0123456789abcdef';
const ADDRESS = 'donor@example.com';
const TX = 'f3b9a0c2-1d4e-4a7b-9c6d-2e8f10a5b7c3';

let fetched: string[];
let fetchMock: Mock<(input: RequestInfo | URL) => Promise<Response>>;
let consoleError: ReturnType<typeof vi.spyOn>;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Nothing in the Ko-fi path may reach upstream: record every attempt and throw. */
function stubFetch(): void {
  fetched = [];
  fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    fetched.push(url.href);
    throw new Error(`unexpected fetch: ${url.href}`);
  });
  vi.stubGlobal('fetch', fetchMock);
}

function env(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    KOFI_WEBHOOK_TOKEN: TOKEN,
    ...overrides,
  } as unknown as Env;
}

type Payload = Record<string, unknown>;

function payload(overrides: Payload = {}): Payload {
  return {
    verification_token: TOKEN,
    message_id: 'e1c0d9a8-0000-4000-8000-000000000001',
    timestamp: '2026-12-24T03:00:00Z',
    type: 'Donation',
    is_public: true,
    from_name: 'Jo Donor',
    message: 'Good luck with it',
    amount: '5.00',
    url: 'https://ko-fi.com/Home/CoffeeShop?txid=x',
    email: ADDRESS,
    currency: 'USD',
    is_subscription_payment: false,
    is_first_subscription_payment: false,
    kofi_transaction_id: TX,
    shop_items: null,
    tier_name: null,
    shipping: null,
    ...overrides,
  };
}

function formRequest(body: string, headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request(new URL('/kofi/webhook', RESOURCE), {
    method,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    ...(method === 'GET' ? {} : { body }),
  });
}

function form(data: unknown): string {
  return new URLSearchParams({ data: typeof data === 'string' ? data : JSON.stringify(data) }).toString();
}

function deliver(data: Payload = payload(), environment: Env = env()): Promise<Response> {
  return worker.fetch(formRequest(form(data)), environment, CTX);
}

async function answer(response: Response): Promise<{ status: number; body: Record<string, unknown> }> {
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

interface KofiRow {
  kofi_transaction_id: string;
  message_id: string;
  type: string;
  amount: string | null;
  currency: string | null;
  email: string | null;
  from_name: string | null;
  received_at: number;
  outcome: string;
  mail_attempts: number;
  claimed_at: number | null;
  claimed_tenant_id: string | null;
  email_status: string;
  email_attempts: number;
  email_claimed_at: number | null;
  email_sent_at: number | null;
  email_updated_at: number | null;
}

async function kofiRows(): Promise<KofiRow[]> {
  return (await db().prepare('SELECT * FROM kofi_donations ORDER BY kofi_transaction_id').all<KofiRow>()).results;
}

async function count(table: string): Promise<number> {
  return (await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
}

beforeEach(async () => {
  await resetSchema();
  await db().prepare('DROP TABLE IF EXISTS email_log').run();
  await db().batch(statements(migration0021).map((sql) => db().prepare(sql)));
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the Ko-fi webhook: what it refuses', () => {
  it('answers 405 to any method but POST and writes nothing', async () => {
    const response = await worker.fetch(formRequest('', {}, 'GET'), env(), CTX);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    expect(await count('kofi_donations')).toBe(0);
  });

  it('refuses closed, touching nothing, when the secret is missing or empty', async () => {
    // Even a delivery whose own token is empty or absent must not match an unset secret.
    for (const secret of [undefined, '']) {
      for (const data of [
        payload(),
        payload({ verification_token: '' }),
        { ...payload(), verification_token: undefined },
      ]) {
        const response = await deliver(data as Payload, env({ KOFI_WEBHOOK_TOKEN: secret }));
        expect((await answer(response)).status).toBe(503);
      }
    }
    expect(await count('kofi_donations')).toBe(0);
    expect(await count('donation_codes')).toBe(0);
    expect(await count('email_log')).toBe(0);
    expect(fetched).toEqual([]);
    expect(consoleError).toHaveBeenCalled();
  });

  it('answers 401 and writes nothing for a wrong, missing, empty, partial or non-string token', async () => {
    const tokens: unknown[] = [
      'wrong',
      '',
      TOKEN.slice(0, -1),
      `${TOKEN}x`,
      TOKEN.toUpperCase(),
      12345,
      null,
      [TOKEN],
      { token: TOKEN },
    ];
    for (const token of tokens) {
      const response = await deliver(payload({ verification_token: token }));
      expect(await answer(response), JSON.stringify(token)).toEqual({ status: 401, body: { error: 'unauthorized' } });
    }
    const missing = payload();
    delete missing.verification_token;
    expect((await answer(await deliver(missing))).status).toBe(401);

    expect(await count('kofi_donations')).toBe(0);
    expect(await count('donation_codes')).toBe(0);
    expect(await count('email_log')).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('answers 400 for a body that is not Ko-fi delivery, with no write', async () => {
    const bodies = [
      '',
      'not a form',
      JSON.stringify(payload()), // the JSON itself rather than the `data` field
      new URLSearchParams({ other: JSON.stringify(payload()) }).toString(),
      form('{nope'),
      form('"a string"'),
      form('[1,2]'),
      form('null'),
    ];
    for (const body of bodies) {
      const response = await worker.fetch(formRequest(body), env(), CTX);
      expect(await answer(response), body).toEqual({ status: 400, body: { error: 'malformed_body' } });
    }
    expect(await count('kofi_donations')).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('answers 400 for a verified delivery that names no transaction or message', async () => {
    for (const overrides of [
      { kofi_transaction_id: undefined },
      { kofi_transaction_id: '' },
      { kofi_transaction_id: 7 },
      { kofi_transaction_id: 'x'.repeat(101) },
      { message_id: undefined },
      { message_id: '   ' },
    ]) {
      const response = await deliver(payload(overrides));
      expect((await answer(response)).status, JSON.stringify(overrides)).toBe(400);
    }
    expect(await count('kofi_donations')).toBe(0);
    expect(await count('donation_codes')).toBe(0);
  });

  it('refuses a body over the cap without reading the rest or touching the database', async () => {
    const padded = form(payload({ message: 'x'.repeat(MAX_EVENT_BYTES) }));
    expect(padded.length).toBeGreaterThan(MAX_EVENT_BYTES);
    const declared = await worker.fetch(formRequest(padded, { 'content-length': String(padded.length) }), env(), CTX);
    expect((await answer(declared)).status).toBe(413);

    // An understated Content-Length does not stream past the cap: the reader counts what it receives.
    const chunk = new TextEncoder().encode('x'.repeat(1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_EVENT_BYTES * 4) {
          controller.close();
          return;
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const streamed = await worker.fetch(
      new Request(new URL('/kofi/webhook', RESOURCE), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '10' },
        body: stream,
        // @ts-expect-error workerd needs `duplex` for a streamed request body
        duplex: 'half',
      }),
      env(),
      CTX,
    );
    expect((await answer(streamed)).status).toBe(413);
    expect(sent).toBeLessThan(MAX_EVENT_BYTES * 4);

    expect(await count('kofi_donations')).toBe(0);
    expect(await count('donation_codes')).toBe(0);
    expect(fetched).toEqual([]);
  });
});

describe('the Ko-fi webhook: a recording, not a mint', () => {
  it('records a qualifying donation as pending and mints, mails and returns no code', async () => {
    const response = await deliver();
    const raw = (await response.json()) as Record<string, unknown>;
    const sample = await deriveKofiDonationCode('kofi-webhook-sample-key', TX);
    expect(raw).toEqual({ received: true, outcome: 'pending', created: true });
    expect(JSON.stringify(raw)).not.toContain(ADDRESS);
    expect(JSON.stringify(raw)).not.toContain(sample.code);
    expect(JSON.stringify(raw)).not.toContain(sample.code.replaceAll('-', ''));
    expect(JSON.stringify(raw)).not.toContain(sample.hash);

    const rows = await kofiRows();
    expect(rows).toEqual([
      {
        kofi_transaction_id: TX,
        message_id: 'e1c0d9a8-0000-4000-8000-000000000001',
        type: 'Donation',
        amount: '5.00',
        currency: 'USD',
        email: ADDRESS,
        from_name: 'Jo Donor',
        received_at: expect.any(Number),
        outcome: 'pending',
        mail_attempts: 0,
        claimed_at: null,
        claimed_tenant_id: null,
        email_status: 'none',
        email_attempts: 0,
        email_claimed_at: null,
        email_sent_at: null,
        email_updated_at: null,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(sample.code.replaceAll('-', ''));
    expect(JSON.stringify(rows)).not.toContain(sample.hash);
    expect(await count('donation_codes')).toBe(0);
    expect(await count('email_log')).toBe(0);
    expect(fetched).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('answers a replay 200 and keeps the first delivery’s row', async () => {
    await deliver();
    for (let replay = 0; replay < 3; replay += 1) {
      expect(
        await answer(await deliver(payload({ message_id: `redelivery-${replay}`, email: 'other@example.com' }))),
      ).toEqual({ status: 200, body: { received: true, outcome: 'pending', created: false } });
    }
    expect(await kofiRows()).toHaveLength(1);
    expect((await kofiRows())[0]).toMatchObject({
      message_id: 'e1c0d9a8-0000-4000-8000-000000000001',
      email: ADDRESS,
      outcome: 'pending',
    });
    expect(await count('donation_codes')).toBe(0);
    expect(await count('email_log')).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('answers a replay with the stored outcome even when its own fields classify differently', async () => {
    const first = await deliver(payload({ email: undefined }));
    expect(await answer(first)).toEqual({
      status: 200,
      body: { received: true, outcome: 'no_email', created: true },
    });
    const retry = await deliver(payload({ email: 'late@example.com' }));
    expect(await answer(retry)).toEqual({
      status: 200,
      body: { received: true, outcome: 'no_email', created: false },
    });
    expect(await count('kofi_donations')).toBe(1);
    expect(await kofiRows()).toMatchObject([{ outcome: 'no_email', email: null }]);
  });

  it('is reachable with no session, no bearer and no Origin, and calls no upstream', async () => {
    const request = new Request(new URL('/kofi/webhook', RESOURCE), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form(payload()),
    });
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('origin')).toBeNull();

    const response = await worker.fetch(request, env({ AUTH: undefined }), CTX);
    expect(response.status).toBe(200);
    expect(fetched).toEqual([]);
  });

  it('accepts the Ko-fi floor, an amount below PayPal’s floor, and the ceiling as pending', async () => {
    expect((await deliver(payload({ kofi_transaction_id: 'floor', amount: '1.00' }))).status).toBe(200);
    expect((await deliver(payload({ kofi_transaction_id: 'below-paypal-floor', amount: '1.24' }))).status).toBe(200);
    expect((await deliver(payload({ kofi_transaction_id: 'ceiling', amount: '500.00' }))).status).toBe(200);
    expect(await kofiRows()).toMatchObject([
      { kofi_transaction_id: 'below-paypal-floor', outcome: 'pending', amount: '1.24' },
      { kofi_transaction_id: 'ceiling', outcome: 'pending', amount: '500.00' },
      { kofi_transaction_id: 'floor', outcome: 'pending', amount: '1.00' },
    ]);
    expect(await count('donation_codes')).toBe(0);
    expect(fetched).toEqual([]);
  });
});

describe('the Ko-fi webhook: a monthly supporter', () => {
  for (const [name, first] of [
    ['first payment', true],
    ['later payment', false],
  ] as const) {
    it(`records a ${name} as pending, like a donation`, async () => {
      const data = payload({
        type: 'Subscription',
        is_subscription_payment: true,
        is_first_subscription_payment: first,
      });

      expect(await answer(await deliver(data))).toEqual({
        status: 200,
        body: { received: true, outcome: 'pending', created: true },
      });
      expect(await kofiRows()).toMatchObject([{ type: 'Subscription', outcome: 'pending', email: ADDRESS }]);
    });
  }

  it('records a second payment with its own transaction id as its own row', async () => {
    const monthly = { type: 'Subscription', is_subscription_payment: true };
    await deliver(payload(monthly));
    await deliver(payload({ ...monthly, kofi_transaction_id: 'renewal-2' }));

    expect(await kofiRows()).toMatchObject([{ outcome: 'pending' }, { outcome: 'pending' }]);
  });
});

describe('the Ko-fi webhook: what is not a donation', () => {
  const cases: [string, Payload, string][] = [
    ['a commission', { type: 'Commission' }, 'ignored:type'],
    ['a shop order', { type: 'Shop Order', shop_items: [{ direct_link_code: 'x' }] }, 'ignored:type'],
    ['an unknown type', { type: undefined }, 'ignored:type'],
    ['another currency', { currency: 'EUR' }, 'ignored:currency'],
    ['a lowercase currency', { currency: 'usd' }, 'ignored:currency'],
    ['no currency', { currency: undefined }, 'ignored:currency'],
    ['an amount under the floor', { amount: '0.99' }, 'ignored:amount'],
    ['an amount over the ceiling', { amount: '500.01' }, 'ignored:amount'],
    ['an amount that is not money', { amount: 'five' }, 'ignored:amount'],
    ['a numeric amount', { amount: 5 }, 'ignored:amount'],
    ['no amount', { amount: undefined }, 'ignored:amount'],
  ];

  for (const [name, overrides, outcome] of cases) {
    it(`records ${name} as ${outcome}, keeping no email or name`, async () => {
      expect(await answer(await deliver(payload(overrides)))).toEqual({
        status: 200,
        body: { received: true, outcome, created: true },
      });
      const rows = await kofiRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome,
        mail_attempts: 0,
        email: null,
        from_name: null,
        claimed_at: null,
        claimed_tenant_id: null,
        email_status: 'none',
        email_attempts: 0,
        email_claimed_at: null,
        email_sent_at: null,
        email_updated_at: null,
      });
      expect(await count('donation_codes')).toBe(0);
      expect(await count('email_log')).toBe(0);
      expect(fetched).toEqual([]);

      // A retry of an ignored payment changes nothing either.
      expect((await deliver(payload(overrides))).status).toBe(200);
      expect(await count('kofi_donations')).toBe(1);
      expect(await count('donation_codes')).toBe(0);
    });
  }
});

describe('the Ko-fi webhook: a qualifying donation with an unusable email', () => {
  for (const [name, email] of [
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['not an address', 'not-an-email'],
    ['an address with an angle bracket', 'a@b.com<script>'],
    ['not a string', 42],
  ] as const) {
    it(`records no_email when the email is ${name}`, async () => {
      expect(await answer(await deliver(payload({ email })))).toEqual({
        status: 200,
        body: { received: true, outcome: 'no_email', created: true },
      });
      expect(await kofiRows()).toMatchObject([
        {
          outcome: 'no_email',
          email: null,
          from_name: 'Jo Donor',
          amount: '5.00',
          currency: 'USD',
          mail_attempts: 0,
          claimed_at: null,
          claimed_tenant_id: null,
          email_status: 'none',
          email_attempts: 0,
          email_claimed_at: null,
          email_sent_at: null,
          email_updated_at: null,
        },
      ]);
      expect(await count('donation_codes')).toBe(0);
      expect(await count('email_log')).toBe(0);
      expect(fetched).toEqual([]);

      // A retry that now carries an address changes nothing: the first delivery decided.
      expect((await deliver(payload({ email: ADDRESS }))).status).toBe(200);
      expect(await kofiRows()).toMatchObject([{ outcome: 'no_email', email: null }]);
      expect(fetched).toEqual([]);
    });
  }
});
