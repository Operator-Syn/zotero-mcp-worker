import {
  BOOST_DURATION_DAYS,
  BOOST_MULTIPLIER,
  DonationCodeRepository,
  hashDonationCodeInput,
  TenantsRepository,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import { MAX_EVENT_BYTES } from '../src/donations';
import worker from '../src/index';
import { donationCodeMailKey, KOFI_LOG_SCOPE } from '../src/kofi';
import { sendMail } from '../src/mail';
import { donationCode } from '../src/mail-templates/donation-code';
import {
  CARD_WIDTH_PX,
  desk,
  deskDeep,
  ink,
  inkSoft,
  manila,
  marker,
  mono,
  paper,
  paperOld,
  redPen,
  serif,
} from '../src/mail-templates/palette';
import { RECEIPT_REPLY_ADDRESS } from '../src/mail-templates/receipt';
import { escapeHtml } from '../src/mail-templates/shared';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issue #278: `POST /kofi/webhook`. Ko-fi's delivery is one form field holding JSON, authenticated by a
 * static token in that JSON; a qualifying donation with a shared address mints one code and mails it. One
 * `fetch` stub is the only upstream and it answers only Mailjet, so a call to PayPal or Zotero fails the
 * test by throwing. The code in the mail redeems through the real redeem route.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const TOKEN = 'kofi-verification-token-0123456789abcdef';
const ADDRESS = 'donor@example.com';
const TX = 'f3b9a0c2-1d4e-4a7b-9c6d-2e8f10a5b7c3';
const DAY = 24 * 60 * 60 * 1000;
const SECRETS = { MAILJET_API_KEY: 'mj-public-key-0123456789', MAILJET_SECRET_KEY: 'mj-private-secret-abcdef' };
const SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"donor@example.com","MessageID":1,"MessageUUID":"u"}]}]}';
const SESSION = 'live-session-id-0000000000000000';

let mailjet: Mock<(href: string, init?: RequestInit) => Response | Promise<Response>>;
let fetched: string[];
let consoleError: ReturnType<typeof vi.spyOn>;
let consoleLog: ReturnType<typeof vi.spyOn>;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Mailjet is the only host that answers; anything else is recorded and then fails the test by throwing. */
function stubFetch(answer: () => Response | Promise<Response> = () => new Response(SUCCESS)): void {
  fetched = [];
  mailjet = vi.fn<(href: string, init?: RequestInit) => Response | Promise<Response>>(async () => answer());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      fetched.push(url.hostname);
      if (url.hostname === 'api.mailjet.com') return mailjet(url.href, init);
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
}

function env(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    ...SECRETS,
    KOFI_WEBHOOK_TOKEN: TOKEN,
    AUTH: { validateConnectSession: async () => ({ accountId: 0 }) },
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
  outcome: string;
  mail_attempts: number;
}

async function kofiRows(): Promise<KofiRow[]> {
  return (await db().prepare('SELECT * FROM kofi_donations ORDER BY kofi_transaction_id').all<KofiRow>()).results;
}

async function count(table: string): Promise<number> {
  return (await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
}

interface LogRow {
  tenant_id: string;
  template: string;
  idempotency_key: string;
  recipient: string;
  status: string;
}

async function logRows(): Promise<LogRow[]> {
  return (
    await db()
      .prepare('SELECT tenant_id, template, idempotency_key, recipient, status FROM email_log ORDER BY id')
      .all<LogRow>()
  ).results;
}

function sentBody(call = 0): { Subject: string; TextPart: string; HTMLPart: string; To: { Email: string }[] } {
  const init = mailjet.mock.calls[call]?.[1] as RequestInit;
  return (JSON.parse(String(init.body)) as { Messages: never[] }).Messages[0] as never;
}

/** The code is the last line of the text part: the one the mail sets on its own slip. */
function codeIn(call = 0): string {
  const lines = sentBody(call)
    .TextPart.split('\n')
    .filter((line) => line.trim() !== '');
  return lines[lines.length - 1] as string;
}

async function person(): Promise<{ accountId: number; tenantId: string }> {
  const repo = new TenantsRepository(db());
  const account = await repo.createAccount({ authIssuer: 'https://accounts.google.com', authSubject: 'kofi-donor' });
  await repo.createTenant({ id: `acct_${account.id}`, accountId: account.id });
  return { accountId: account.id, tenantId: `acct_${account.id}` };
}

function redeem(code: string, accountId: number): Promise<Response> {
  return worker.fetch(
    new Request(new URL('/connect/donate/redeem', RESOURCE), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `connect_session=${SESSION}` },
      body: JSON.stringify({ code }),
    }),
    env({ AUTH: { validateConnectSession: async () => ({ accountId }) } }),
    CTX,
  );
}

async function boostOf(tenantId: string): Promise<number | null> {
  return (await new TenantsRepository(db()).getTenant(tenantId))?.boostUntil ?? null;
}

beforeEach(async () => {
  await resetSchema();
  await db().prepare('DROP TABLE IF EXISTS email_log').run();
  await db().batch(statements(migration0021).map((sql) => db().prepare(sql)));
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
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

describe('the Ko-fi webhook: a donation with an address', () => {
  it('mints one code, mails it once, and records one row of each', async () => {
    const response = await deliver();
    expect(await answer(response)).toEqual({ status: 200, body: { received: true } });

    expect(await kofiRows()).toEqual([
      {
        kofi_transaction_id: TX,
        message_id: 'e1c0d9a8-0000-4000-8000-000000000001',
        type: 'Donation',
        amount: '5.00',
        currency: 'USD',
        email: ADDRESS,
        from_name: 'Jo Donor',
        received_at: expect.any(Number),
        outcome: 'code_sent',
        mail_attempts: 1,
      },
    ]);
    expect(await count('donation_codes')).toBe(1);
    expect(await logRows()).toEqual([
      {
        tenant_id: KOFI_LOG_SCOPE,
        template: 'donation-code',
        idempotency_key: `donation-code:${TX}`,
        recipient: ADDRESS,
        status: 'sent',
      },
    ]);
    expect(KOFI_LOG_SCOPE).toBe('kofi');
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(fetched).toEqual(['api.mailjet.com']);

    const message = sentBody();
    expect(message.To).toEqual([{ Email: ADDRESS }]);
    expect(message.Subject).toBe('Your Eisora donation code');
    expect(message.Subject).not.toContain(codeIn());
    expect(message.TextPart).toContain('5.00 USD');
    expect(message.HTMLPart).toContain(codeIn());
    expect(codeIn()).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{2}$/);
  });

  it('sends a code that redeems through the redeem route for one thirty-day boost, once', async () => {
    const { accountId, tenantId } = await person();
    await deliver();
    const code = codeIn();

    const first = await redeem(code, accountId);
    expect(first.status).toBe(200);
    const until = await boostOf(tenantId);
    const row = await new DonationCodeRepository(db()).byHash((await hashDonationCodeInput(code)) as string);
    expect(row).toMatchObject({ amount: '5.00', redeemedTenantId: tenantId });
    expect(until).toBe((row?.redeemedAt as number) + BOOST_DURATION_DAYS * DAY);

    // The code is spent: the same mail's code buys nothing the second time.
    expect((await redeem(code, accountId)).status).toBe(422);
    expect(await boostOf(tenantId)).toBe(until);
  });

  it('answers a replay of the same delivery 200 with no second code, no second mail and the boost unchanged', async () => {
    const { accountId, tenantId } = await person();
    await deliver();
    await redeem(codeIn(), accountId);
    const until = await boostOf(tenantId);

    for (let replay = 0; replay < 3; replay += 1) {
      expect(await answer(await deliver(payload({ message_id: `redelivery-${replay}` })))).toEqual({
        status: 200,
        body: { received: true },
      });
    }

    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(await count('donation_codes')).toBe(1);
    expect(await count('email_log')).toBe(1);
    expect((await kofiRows())[0]).toMatchObject({
      outcome: 'code_sent',
      mail_attempts: 1,
      message_id: expect.any(String),
    });
    expect((await kofiRows())[0]?.message_id).toBe('e1c0d9a8-0000-4000-8000-000000000001');
    expect(await boostOf(tenantId)).toBe(until);
  });

  it('is reachable with no session, no bearer and no Origin, and calls neither PayPal nor Zotero', async () => {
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
    expect(fetched.every((host) => host === 'api.mailjet.com')).toBe(true);
    expect(fetched.join()).not.toMatch(/paypal|zotero/);
  });

  it('keeps the plaintext code out of every row and every log line', async () => {
    await deliver();
    const code = codeIn();
    const canonical = code.replaceAll('-', '');
    const stored = JSON.stringify([
      ...(await db().prepare('SELECT * FROM kofi_donations').all()).results,
      ...(await db().prepare('SELECT * FROM donation_codes').all()).results,
      ...(await db().prepare('SELECT * FROM email_log').all()).results,
    ]);
    expect(stored).not.toContain(code);
    expect(stored).not.toContain(canonical);
    const logged = JSON.stringify([...consoleError.mock.calls, ...consoleLog.mock.calls]);
    expect(logged).not.toContain(canonical);
    expect(logged).not.toContain(code);
  });
});

describe('the Ko-fi webhook: a mail that does not go', () => {
  it('answers 500, retries under the next key with a fresh code, then stops', async () => {
    let calls = 0;
    stubFetch(() => (++calls === 1 ? new Response('{"ErrorMessage":"down"}', { status: 500 }) : new Response(SUCCESS)));

    const first = await answer(await deliver());
    expect(first).toEqual({ status: 500, body: { error: 'mail_failed' } });
    expect((await kofiRows())[0]).toMatchObject({ outcome: 'mail_failed', mail_attempts: 1 });
    expect(await count('donation_codes')).toBe(1);
    expect(await logRows()).toMatchObject([{ idempotency_key: `donation-code:${TX}`, status: 'failed' }]);
    const undelivered = codeIn(0);

    const second = await answer(await deliver());
    expect(second).toEqual({ status: 200, body: { received: true } });
    expect((await kofiRows())[0]).toMatchObject({ outcome: 'code_sent', mail_attempts: 2 });
    expect(await logRows()).toMatchObject([
      { idempotency_key: `donation-code:${TX}`, status: 'failed' },
      { idempotency_key: `donation-code:${TX}:2`, status: 'sent' },
    ]);
    expect(await count('donation_codes')).toBe(2);
    expect(mailjet).toHaveBeenCalledTimes(2);
    expect(codeIn(1)).not.toBe(undelivered);

    // The retry's code works.
    const { accountId } = await person();
    expect((await redeem(codeIn(1), accountId)).status).toBe(200);

    const third = await answer(await deliver());
    expect(third).toEqual({ status: 200, body: { received: true } });
    expect(mailjet).toHaveBeenCalledTimes(2);
    expect(await count('donation_codes')).toBe(2);
    expect(await count('email_log')).toBe(2);
    expect((await kofiRows())[0]).toMatchObject({ outcome: 'code_sent', mail_attempts: 2 });
  });

  it('keeps retrying under :2, :3 while the mail keeps failing, and never reuses a spent key', async () => {
    stubFetch(() => new Response('{"ErrorMessage":"down"}', { status: 500 }));
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await deliver()).status).toBe(500);
    }
    expect((await logRows()).map((row) => row.idempotency_key)).toEqual([
      `donation-code:${TX}`,
      `donation-code:${TX}:2`,
      `donation-code:${TX}:3`,
    ]);
    expect((await kofiRows())[0]).toMatchObject({ outcome: 'mail_failed', mail_attempts: 3 });
    expect(await count('donation_codes')).toBe(3);
    expect(donationCodeMailKey(TX, 1)).toBe(`donation-code:${TX}`);
    expect(donationCodeMailKey(TX, 2)).toBe(`donation-code:${TX}:2`);
  });

  it('answers 500, so Ko-fi retries, when Mailjet says error with a 200', async () => {
    stubFetch(
      () => new Response('{"Messages":[{"Status":"error","Errors":[{"ErrorCode":"mj-0004"}]}]}', { status: 200 }),
    );
    expect((await deliver()).status).toBe(500);
    expect((await kofiRows())[0]?.outcome).toBe('mail_failed');
  });

  it('answers 500 and sends nothing when the Mailjet secrets are missing, then recovers', async () => {
    const without = env({ MAILJET_API_KEY: undefined });
    expect((await deliver(payload(), without)).status).toBe(500);
    expect(mailjet).not.toHaveBeenCalled();
    expect((await kofiRows())[0]).toMatchObject({ outcome: 'mail_failed', mail_attempts: 1 });

    expect((await deliver()).status).toBe(200);
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect((await logRows()).map((row) => row.idempotency_key)).toEqual([`donation-code:${TX}:2`]);
  });
});

describe('the Ko-fi webhook: what is not a donation', () => {
  const cases: [string, Payload, string][] = [
    ['a subscription', { type: 'Subscription', is_subscription_payment: true }, 'ignored:type'],
    ['a commission', { type: 'Commission' }, 'ignored:type'],
    ['a shop order', { type: 'Shop Order', shop_items: [{ direct_link_code: 'x' }] }, 'ignored:type'],
    ['an unknown type', { type: undefined }, 'ignored:type'],
    ['another currency', { currency: 'EUR' }, 'ignored:currency'],
    ['a lowercase currency', { currency: 'usd' }, 'ignored:currency'],
    ['no currency', { currency: undefined }, 'ignored:currency'],
    ['an amount under the floor', { amount: '1.24' }, 'ignored:amount'],
    ['an amount over the ceiling', { amount: '500.01' }, 'ignored:amount'],
    ['an amount that is not money', { amount: 'five' }, 'ignored:amount'],
    ['a numeric amount', { amount: 5 }, 'ignored:amount'],
    ['no amount', { amount: undefined }, 'ignored:amount'],
  ];

  for (const [name, overrides, outcome] of cases) {
    it(`records ${name} as ${outcome} and mints and mails nothing`, async () => {
      expect(await answer(await deliver(payload(overrides)))).toEqual({ status: 200, body: { received: true } });
      const rows = await kofiRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome, mail_attempts: 0, email: null, from_name: null });
      expect(await count('donation_codes')).toBe(0);
      expect(await count('email_log')).toBe(0);
      expect(mailjet).not.toHaveBeenCalled();
      expect(fetched).toEqual([]);

      // A retry of an ignored payment is also nothing.
      expect((await deliver(payload(overrides))).status).toBe(200);
      expect(await count('kofi_donations')).toBe(1);
      expect(await count('donation_codes')).toBe(0);
    });
  }

  it('accepts the floor and the ceiling exactly', async () => {
    expect((await deliver(payload({ kofi_transaction_id: 'floor', amount: '1.25' }))).status).toBe(200);
    expect((await deliver(payload({ kofi_transaction_id: 'ceiling', amount: '500.00' }))).status).toBe(200);
    expect((await kofiRows()).map((row) => row.outcome)).toEqual(['code_sent', 'code_sent']);
    expect(await count('donation_codes')).toBe(2);
  });
});

describe('the Ko-fi webhook: a donation with nowhere to send the code', () => {
  for (const [name, email] of [
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['not an address', 'not-an-email'],
    ['an address with an angle bracket', 'a@b.com<script>'],
    ['not a string', 42],
  ] as const) {
    it(`records no_email when the email is ${name}, and mints nothing`, async () => {
      expect(await answer(await deliver(payload({ email })))).toEqual({ status: 200, body: { received: true } });
      expect(await kofiRows()).toMatchObject([
        { outcome: 'no_email', email: null, from_name: 'Jo Donor', amount: '5.00', currency: 'USD', mail_attempts: 0 },
      ]);
      expect(await count('donation_codes')).toBe(0);
      expect(await count('email_log')).toBe(0);
      expect(mailjet).not.toHaveBeenCalled();

      // A retry that now carries an address changes nothing: the first delivery decided.
      expect((await deliver(payload({ email: ADDRESS }))).status).toBe(200);
      expect(await count('donation_codes')).toBe(0);
      expect(mailjet).not.toHaveBeenCalled();
    });
  }
});

describe('the donation-code template', () => {
  const CODE = 'A1B2-C3D4-E5F6-G7H8-J9K0-MNPQ-RS';
  const VARS = { code: CODE, amount: '5.00', currency: 'USD' };

  it('is a service message that declares exactly its three vars, and is registered', async () => {
    expect(donationCode.class).toBe('service');
    expect([...donationCode.vars].sort()).toEqual(['amount', 'code', 'currency']);
    expect(Object.keys(VARS).sort()).toEqual([...donationCode.vars].sort());

    const sent = await sendMail(db(), SECRETS, {
      tenantId: KOFI_LOG_SCOPE,
      to: ADDRESS,
      template: 'donation-code',
      vars: VARS,
      idempotencyKey: donationCodeMailKey('direct', 1),
    });
    expect(sent).toMatchObject({ status: 'sent' });
    expect(sentBody().Subject).toBe(donationCode.render(VARS).subject);
    expect(sentBody().TextPart).toBe(donationCode.render(VARS).text);
  });

  it('refuses a tenant-less send: the scope is a name, not an absence', async () => {
    const refused = await sendMail(db(), SECRETS, {
      tenantId: '',
      to: ADDRESS,
      template: 'donation-code',
      vars: VARS,
      idempotencyKey: 'k',
    });
    expect(refused).toMatchObject({ status: 'failed', reason: 'config' });
    expect(mailjet).not.toHaveBeenCalled();
  });

  it('puts the code on its own slip and never in the subject', () => {
    const rendered = donationCode.render(VARS);
    expect(rendered.subject).toBe('Your Eisora donation code');
    expect(rendered.subject).not.toContain(CODE);
    expect(rendered.text.split('\n')).toContain(CODE);
    expect(rendered.text.trimEnd().split('\n').pop()).toBe(CODE);
    expect(rendered.html).toContain(
      `font-family:${mono}; font-size:13px; line-height:1.45; word-break:break-all;">${CODE}</span>`,
    );
    expect(rendered.html.split(CODE)).toHaveLength(2);
    expect(rendered.html.match(new RegExp(`<title>[^<]*${CODE}`))).toBeNull();
  });

  it('says what the code buys from the constants, and how to spend it', () => {
    expect(BOOST_MULTIPLIER).toBe(2);
    const { text, html } = donationCode.render(VARS);
    for (const part of [text, html]) {
      expect(part).toContain('donation of 5.00 USD');
      expect(part).toContain(`${BOOST_DURATION_DAYS} days of a doubled allowance`);
      expect(part).toContain('Payments page');
      expect(part).toContain('code field');
    }
    expect(BOOST_DURATION_DAYS).toBe(30);
  });

  it('marks exactly one paragraph, and it is the operator-address line, with no reply-to', () => {
    const rendered = donationCode.render(VARS);
    const sentence = `If anything about this message looks wrong, write to ${RECEIPT_REPLY_ADDRESS} and we will look at it.`;
    expect(rendered.html.match(new RegExp(`background-color:${marker}`, 'g'))).toHaveLength(1);
    expect(rendered.html).toContain(
      `background-color:${marker}; padding:2px 4px; -webkit-box-decoration-break:clone; box-decoration-break:clone;">${sentence}</span>`,
    );
    expect(rendered.text).toContain(sentence);
    expect(Object.keys(rendered).sort()).toEqual(['html', 'subject', 'text']);
  });

  it('is plain: no exclamation mark, no unsubscribe, no footer, no offer, no link, nothing remote', () => {
    const rendered = donationCode.render(VARS);
    for (const part of [rendered.subject, rendered.text, rendered.html.replace('<!doctype html>', '')]) {
      expect(part).not.toContain('!');
      expect(part).not.toMatch(/unsubscribe|manage (your )?(email|preferences)|donate again|upgrade|discount/i);
    }
    expect(rendered.html).not.toMatch(/<a[ >]|<img|<link|<script|url\(|<footer|https?:\/\//i);
    expect(rendered.text).not.toMatch(/https?:\/\//i);
  });

  it('carries the same words in the text part as in the HTML part, undecorated', () => {
    const rendered = donationCode.render(VARS);
    expect(rendered.text).not.toMatch(/<[a-z/]/i);
    for (const sentence of rendered.text
      .split('\n\n')
      .map((line) => line.trim())
      .filter(Boolean)) {
      expect(rendered.html).toContain(escapeHtml(sentence));
    }
  });

  it('is written on the same paper, with every colour a palette hex', () => {
    const { html } = donationCode.render(VARS);
    expect(html).toContain(`background-color:${paper}`);
    expect(html).toContain(`background-color:${desk}`);
    expect(html).toContain(`background-color:${manila}`);
    expect(html).toContain(`color:${ink}`);
    expect(html).toContain(`font-family:${serif}`);
    expect(html).toContain(`max-width:${CARD_WIDTH_PX}px`);
    expect(html).toContain('content="light"');
    const allowed = new Set([paper, paperOld, desk, deskDeep, ink, inkSoft, redPen, marker, manila]);
    const hexes = html.match(/#[0-9a-f]{6}\b/gi) ?? [];
    expect(hexes.length).toBeGreaterThan(0);
    for (const hex of hexes) expect(allowed.has(hex.toLowerCase()), hex).toBe(true);
  });

  it('refuses a var that is not what it says', () => {
    const bad: Record<keyof typeof VARS, unknown[]> = {
      code: ['', '   ', 'AB CD', 'AB\nCD', 'AB_CD', 'AB<script>', 'AB&amp;', 'ÀB-CD', 'AB.CD', 7, undefined],
      amount: ['', '5.001', '-1', '1e3', ' 5.00', '$5', '5,00', 5],
      currency: ['', 'usd', 'US', 'USDD', ' USD', 5],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values) {
        expect(() => donationCode.render({ ...VARS, [name]: value } as never), `${name}=${String(value)}`).toThrow();
      }
    }
  });

  it('fails a bad var before anything is claimed or fetched', async () => {
    const refused = await sendMail(db(), SECRETS, {
      tenantId: KOFI_LOG_SCOPE,
      to: ADDRESS,
      template: 'donation-code',
      vars: { ...VARS, code: 'AB CD' },
      idempotencyKey: donationCodeMailKey('bad', 1),
    });
    expect(refused).toMatchObject({ status: 'failed', reason: 'config' });
    expect(mailjet).not.toHaveBeenCalled();
    expect(await count('email_log')).toBe(0);
  });
});
