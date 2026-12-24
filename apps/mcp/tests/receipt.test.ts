import {
  BOOST_DURATION_DAYS,
  DonationInvoiceRepository,
  effectiveLimits,
  MAILJET_SEND_URL,
  sendMail,
  TenantsRepository,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import {
  CARD_WIDTH_PX,
  desk,
  deskDeep,
  ink,
  inkSoft,
  manila,
  marker,
  paper,
  paperOld,
  redPen,
  serif,
} from '../../../packages/core/src/mail-templates/palette';
import { RECEIPT_REPLY_ADDRESS, receipt } from '../../../packages/core/src/mail-templates/receipt';
import { escapeHtml } from '../../../packages/core/src/mail-templates/shared';
import { receiptMailKey } from '../src/donations';
import worker from '../src/index';
import { letterInstant } from '../src/notice-mail';
import { forgetAccessToken } from '../src/paypal';
import { db, resetSchema, seed, TEST_ENV, tenantA } from './helpers/isolation';

/**
 * Issue #137: the receipt a donor gets when a verified, fully paid `PAID` delivery has granted the boost.
 * One `fetch` stub answers PayPal's token and verification endpoints and routes the Mailjet address to a
 * Mailjet mock, so a test counts the sends exactly. The clock is fixed, so the boost's end is a number the
 * test can state; the figures printed are compared with `effectiveLimits` and the core constants, never
 * with a literal.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const TENANT = tenantA();
const ADDRESS = 'donor@example.com';
const FIXED_NOW = Date.parse('2026-12-24T01:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const SECRETS = { MAILJET_API_KEY: 'mj-public-key-0123456789', MAILJET_SECRET_KEY: 'mj-private-secret-abcdef' };
const SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"donor@example.com","MessageID":1,"MessageUUID":"u"}]}]}';
const INVOICE_ID = 'INV2-RCPT-0001';

const SIGNATURE_HEADERS: Record<string, string> = {
  'paypal-transmission-id': 'transmission-1',
  'paypal-transmission-time': '2026-12-24T01:00:00Z',
  'paypal-transmission-sig': 'signature-1',
  'paypal-cert-url': 'https://api-m.paypal.test/cert.pem',
  'paypal-auth-algo': 'SHA256withRSA',
};

let mailjet: Mock<(href: string, init?: RequestInit) => Response | Promise<Response>>;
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

/** PayPal's two endpoints and Mailjet, on the one global `fetch`; anything else is a test failure. */
function stubFetch(answer: () => Response | Promise<Response> = () => new Response(SUCCESS)): void {
  mailjet = vi.fn<(href: string, init?: RequestInit) => Response | Promise<Response>>(async () => answer());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === new URL(MAILJET_SEND_URL).hostname) return mailjet(url.href, init);
      if (url.pathname === '/v1/oauth2/token')
        return Response.json({ access_token: 'test-access-token', expires_in: 3600 });
      if (url.pathname === '/v1/notifications/verify-webhook-signature') {
        return Response.json({ verification_status: 'SUCCESS' });
      }
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
}

function env(): Env {
  return { ...(TEST_ENV as unknown as Record<string, unknown>), ...SECRETS } as unknown as Env;
}

function invoiceBody(overrides: { id?: string; total?: string; currency?: string } = {}): Record<string, unknown> {
  const total = overrides.total ?? '10.00';
  const currency = overrides.currency ?? 'USD';
  return {
    id: overrides.id ?? INVOICE_ID,
    status: 'PAID',
    amount: { currency_code: currency, value: total },
    payments: { paid_amount: { currency_code: currency, value: total } },
    detail: { currency_code: currency, reference: `eisora-tenant:${TENANT.id}` },
  };
}

function paidEvent(id: string, invoice: Record<string, unknown> = invoiceBody()): Record<string, unknown> {
  return { id, create_time: '2026-12-24T01:00:00Z', event_type: 'INVOICING.INVOICE.PAID', resource: { invoice } };
}

function deliver(event: Record<string, unknown>): Promise<Response> {
  return worker.fetch(
    new Request(new URL('/paypal/webhook', String(TEST_ENV.MCP_RESOURCE)), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...SIGNATURE_HEADERS },
      body: JSON.stringify(event),
    }),
    env(),
    CTX,
  );
}

async function setAddress(email: string | null): Promise<void> {
  await db()
    .prepare('UPDATE accounts SET email = ?1 WHERE id = (SELECT account_id FROM tenants WHERE id = ?2)')
    .bind(email, TENANT.id)
    .run();
}

interface LogRow {
  template: string;
  idempotency_key: string;
  recipient: string;
  status: string;
}

async function logRows(): Promise<LogRow[]> {
  return (
    await db().prepare('SELECT template, idempotency_key, recipient, status FROM email_log ORDER BY id').all<LogRow>()
  ).results;
}

async function boostUntil(): Promise<number | null> {
  const tenant = await new TenantsRepository(db()).getTenant(TENANT.id);
  if (tenant === null) throw new Error('seeded tenant disappeared');
  return tenant.boostUntil;
}

function sentBody(call = 0): { Subject: string; TextPart: string; HTMLPart: string; To: { Email: string }[] } {
  const init = mailjet.mock.calls[call]?.[1] as RequestInit;
  return (JSON.parse(String(init.body)) as { Messages: never[] }).Messages[0] as never;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FIXED_NOW);
  await resetSchema();
  await db().prepare('DROP TABLE IF EXISTS email_log').run();
  await db().batch(statements(migration0021).map((sql) => db().prepare(sql)));
  forgetAccessToken(env());
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  await seed(TENANT);
  await setAddress(ADDRESS);
  stubFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const VARS = {
  amount: '10.00',
  currency: 'USD',
  invoiceId: INVOICE_ID,
  endsOn: letterInstant(new Date(FIXED_NOW + BOOST_DURATION_DAYS * DAY).toISOString()),
  dailyCap: 1_234_567,
  rateBurst: 240,
  rateRefillPerSecond: 2,
};

describe('the receipt template', () => {
  it('is a service message that declares exactly its seven vars', () => {
    expect(receipt.class).toBe('service');
    expect([...receipt.vars].sort()).toEqual(
      ['amount', 'currency', 'dailyCap', 'endsOn', 'invoiceId', 'rateBurst', 'rateRefillPerSecond'].sort(),
    );
    expect(Object.keys(VARS).sort()).toEqual([...receipt.vars].sort());
  });

  it('states the amount, currency, invoice id, end instant and the limits it was given', () => {
    const rendered = receipt.render(VARS);
    expect(rendered.subject).toBe('Your Eisora donation receipt');
    for (const part of [rendered.text, rendered.html]) {
      expect(part).toContain(`${VARS.amount} ${VARS.currency}`);
      expect(part).toContain(VARS.invoiceId);
      expect(part).toContain(VARS.endsOn);
      expect(part).toContain(VARS.dailyCap.toLocaleString('en-US'));
      expect(part).toContain(VARS.rateBurst.toLocaleString('en-US'));
      expect(part).toContain(`${VARS.rateRefillPerSecond.toLocaleString('en-US')} per second`);
      expect(part).toContain('your limits return to the base rate');
    }
  });

  it('puts the invoice id on its own line in the text part, as a reference to quote', () => {
    expect(receipt.render(VARS).text.split('\n')).toContain(VARS.invoiceId);
  });

  it('marks exactly one paragraph, and it is the reply-address sentence', () => {
    const rendered = receipt.render(VARS);
    const sentence = `If the amount or the dates look wrong, write to ${RECEIPT_REPLY_ADDRESS} and we will look at it.`;
    expect(rendered.html.match(new RegExp(`background-color:${marker}`, 'g'))).toHaveLength(1);
    expect(rendered.html).toContain(
      `background-color:${marker}; padding:2px 4px; -webkit-box-decoration-break:clone; box-decoration-break:clone;">${sentence}</span>`,
    );
    expect(rendered.text).toContain(sentence);
  });

  it('names the reply address in both parts, and sets no reply-to', () => {
    expect(RECEIPT_REPLY_ADDRESS).toBe('operator.synaciel@gmail.com');
    const rendered = receipt.render(VARS);
    expect(rendered.text).toContain(RECEIPT_REPLY_ADDRESS);
    expect(rendered.html).toContain(RECEIPT_REPLY_ADDRESS);
    expect(Object.keys(rendered).sort()).toEqual(['html', 'subject', 'text']);
  });

  it('is plain: no exclamation mark, no unsubscribe, no footer, no offer, nothing remote', () => {
    const rendered = receipt.render(VARS);
    for (const part of [rendered.subject, rendered.text, rendered.html.replace('<!doctype html>', '')]) {
      expect(part).not.toContain('!');
      expect(part).not.toMatch(/unsubscribe|manage (your )?(email|preferences)|donate again|upgrade/i);
    }
    expect(rendered.html).not.toMatch(/<img|<link|<script|url\(|<footer|https?:\/\//i);
  });

  it('carries the same words in the text part as in the HTML part, undecorated', () => {
    const rendered = receipt.render(VARS);
    expect(rendered.text).not.toMatch(/<[a-z/]/i);
    for (const sentence of rendered.text
      .split('\n\n')
      .map((line) => line.trim())
      .filter(Boolean)) {
      expect(rendered.html).toContain(escapeHtml(sentence));
    }
  });

  it('is written on the same paper, with every colour a palette hex', () => {
    const { html } = receipt.render(VARS);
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
    const bad: Partial<Record<keyof typeof VARS, unknown[]>> = {
      amount: ['', '10.001', '-1', '1e3', ' 10.00', '$10'],
      currency: ['', 'usd', 'US', 'USDD'],
      invoiceId: ['', '   '],
      endsOn: ['', '2027-01-23', '2027-01-23T01:00:00.000Z'],
      dailyCap: [0, -1, 1.5, Number.NaN, '20000'],
      rateBurst: [0, -240, 2.5],
      rateRefillPerSecond: [0, 0.5, -1],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values ?? []) {
        expect(() => receipt.render({ ...VARS, [name]: value } as never), `${name}=${String(value)}`).toThrow();
      }
    }
  });

  it('is registered, goes out through the one entry point, and a bad var fails before anything is claimed', async () => {
    const sent = await sendMail(db(), SECRETS, {
      tenantId: TENANT.id,
      to: ADDRESS,
      template: 'receipt',
      vars: VARS,
      idempotencyKey: receiptMailKey('WH-DIRECT'),
    });
    expect(sent).toMatchObject({ status: 'sent' });
    expect(sentBody().Subject).toBe(receipt.render(VARS).subject);
    expect(sentBody().TextPart).toBe(receipt.render(VARS).text);
    expect(sentBody().To).toEqual([{ Email: ADDRESS }]);

    mailjet.mockClear();
    const before = (await logRows()).length;
    const refused = await sendMail(db(), SECRETS, {
      tenantId: TENANT.id,
      to: ADDRESS,
      template: 'receipt',
      vars: { ...VARS, endsOn: '2027-01-23' },
      idempotencyKey: receiptMailKey('WH-BAD'),
    });
    expect(refused).toMatchObject({ status: 'failed', reason: 'config' });
    expect(mailjet).not.toHaveBeenCalled();
    expect((await logRows()).length).toBe(before);
    expect(consoleError).toHaveBeenCalled();
  });
});

describe('the receipt on a PAID delivery', () => {
  it('sends one receipt for a grant, with the figures the grant produced', async () => {
    const response = await deliver(paidEvent('WH-RCPT-1'));
    expect(response.status).toBe(200);

    const until = await boostUntil();
    expect(until).toBe(FIXED_NOW + BOOST_DURATION_DAYS * DAY);
    expect(await logRows()).toEqual([
      { template: 'receipt', idempotency_key: receiptMailKey('WH-RCPT-1'), recipient: ADDRESS, status: 'sent' },
    ]);
    expect(receiptMailKey('WH-RCPT-1')).toBe('receipt:WH-RCPT-1');
    expect(mailjet).toHaveBeenCalledTimes(1);

    const limits = effectiveLimits(until, new Date(FIXED_NOW));
    const message = sentBody();
    expect(message.To).toEqual([{ Email: ADDRESS }]);
    expect(message.Subject).toBe('Your Eisora donation receipt');
    expect(message.TextPart).toContain('10.00 USD');
    expect(message.TextPart).toContain(INVOICE_ID);
    expect(message.TextPart).toContain(letterInstant(new Date(until as number).toISOString()));
    expect(message.TextPart).toContain(limits.dailyCap.toLocaleString('en-US'));
    expect(message.TextPart).toContain(limits.rateBurst.toLocaleString('en-US'));
    expect(message.TextPart).toContain(`${limits.rateRefillPerSecond.toLocaleString('en-US')} per second`);
    expect(message.TextPart).toContain(RECEIPT_REPLY_ADDRESS);
    expect(message.HTMLPart).toContain(letterInstant(new Date(until as number).toISOString()));
  });

  it('sends nothing on a replay of the same delivery, and the boost is not extended twice', async () => {
    await deliver(paidEvent('WH-RCPT-2'));
    const first = await boostUntil();
    expect(mailjet).toHaveBeenCalledTimes(1);

    vi.setSystemTime(FIXED_NOW + DAY);
    const replay = await deliver(paidEvent('WH-RCPT-2'));

    expect(replay.status).toBe(200);
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(await logRows()).toHaveLength(1);
    expect(await boostUntil()).toBe(first);
  });

  it('takes the currency from the stored invoice row when this service sent the invoice', async () => {
    await new DonationInvoiceRepository(db()).record({
      invoiceId: INVOICE_ID,
      tenantId: TENANT.id,
      amount: '10.00',
      createdAt: FIXED_NOW - 1000,
    });
    // Same code as the event, so the proof that the row was read is the stored currency column.
    await db()
      .prepare('UPDATE donation_invoices SET currency = ?1 WHERE invoice_id = ?2')
      .bind('EUR', INVOICE_ID)
      .run();

    await deliver(paidEvent('WH-RCPT-3'));

    expect(sentBody().TextPart).toContain('10.00 EUR');
    expect(sentBody().TextPart).not.toContain('10.00 USD');
  });

  it('still sends for an invoice this service never sent, from the event values', async () => {
    await deliver(paidEvent('WH-RCPT-4', invoiceBody({ id: 'INV2-FOREIGN-9', total: '25.50' })));

    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(sentBody().TextPart).toContain('25.50 USD');
    expect(sentBody().TextPart).toContain('INV2-FOREIGN-9');
    expect((await logRows()).map((row) => row.status)).toEqual(['sent']);
  });

  it('grants and sends nothing when the account has no address, and logs nothing', async () => {
    await setAddress(null);

    const response = await deliver(paidEvent('WH-RCPT-5'));

    expect(response.status).toBe(200);
    expect(await boostUntil()).toBe(FIXED_NOW + BOOST_DURATION_DAYS * DAY);
    expect(mailjet).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('answers 200 and keeps the grant when Mailjet fails, leaving one failed row', async () => {
    stubFetch(() => new Response('{"ErrorMessage":"down"}', { status: 500 }));

    const response = await deliver(paidEvent('WH-RCPT-6'));

    expect(response.status).toBe(200);
    expect(await boostUntil()).toBe(FIXED_NOW + BOOST_DURATION_DAYS * DAY);
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(await logRows()).toEqual([
      { template: 'receipt', idempotency_key: receiptMailKey('WH-RCPT-6'), recipient: ADDRESS, status: 'failed' },
    ]);
  });

  it('sends nothing for a delivery that does not grant', async () => {
    const notPaid = {
      ...invoiceBody(),
      status: 'PARTIALLY_PAID',
      payments: { paid_amount: { currency_code: 'USD', value: '1.00' } },
    };

    const response = await deliver(paidEvent('WH-RCPT-7', notPaid));

    expect(response.status).toBe(200);
    expect(await boostUntil()).toBeNull();
    expect(mailjet).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
  });
});
