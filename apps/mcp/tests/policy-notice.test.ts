import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import worker from '../src/index';
import { db, resetSchema, seed, TEST_ENV, tenantA, tenantB } from './helpers/isolation';

/**
 * The deploy's notice to customers, at the endpoint the landing workflow calls.
 *
 * Three things are worth proving here and nothing else is: that an unauthenticated
 * caller cannot make the product mail everybody, that the address book is the
 * product's own (a connected customer, not a list someone posts), and that the
 * claim makes a second run a no-op — which is what lets a deploy call this on
 * every publish rather than only on the publishes a human remembers.
 */

const TOKEN = 'notice-token-0000000000000000000000';
const ADDRESS_A = 'first@example.com';
const ADDRESS_B = 'second@example.com';
const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
/** The pair the Worker holds as secrets; fake here, and the provider is stubbed. */
const MAILJET = { MAILJET_API_KEY: 'test-key', MAILJET_SECRET_KEY: 'test-secret' };
/**
 * The provider's answer, built as text rather than with `JSON.stringify`: a 64-bit
 * `MessageID` does not survive a JavaScript number literal, and the whole reason
 * `packages/core/src/mail.ts` reads it out of the raw body is that it must arrive intact.
 */
const MESSAGE_ID = '288230419745182905';
const MAILJET_SUCCESS = `{"Messages":[{"Status":"success","To":[{"Email":"${ADDRESS_A}","MessageID":${MESSAGE_ID}}]}]}`;

let env: Env;
let mailjet: ReturnType<typeof vi.fn>;

function noticeFor(version: unknown, header = `Bearer ${TOKEN}`): Request {
  return new Request('https://mcp.example.com/notices/policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(header === '' ? {} : { authorization: header }) },
    body: JSON.stringify({ version }),
  });
}

async function call(request: Request): Promise<Response> {
  return worker.fetch(request, env, CTX);
}

/** The account a seeded tenant belongs to, with an address on file, as sign-in leaves it. */
async function addressFor(tenantId: string, email: string): Promise<void> {
  await db()
    .prepare('UPDATE accounts SET email = ? WHERE id = (SELECT account_id FROM tenants WHERE id = ?)')
    .bind(email, tenantId)
    .run();
}

async function logRows(): Promise<{ tenant_id: string; template: string; idempotency_key: string; status: string }[]> {
  return (
    await db().prepare('SELECT tenant_id, template, idempotency_key, status FROM email_log ORDER BY id').all<{
      tenant_id: string;
      template: string;
      idempotency_key: string;
      status: string;
    }>()
  ).results;
}

beforeEach(async () => {
  await resetSchema();
  await db().prepare('DROP TABLE IF EXISTS email_log').run();
  const statements = migration0021
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  await db().batch(statements.map((statement) => db().prepare(statement)));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mailjet = vi.fn(async () => new Response(MAILJET_SUCCESS));
  vi.stubGlobal('fetch', mailjet);
  env = { ...TEST_ENV, POLICY_NOTICE_TOKEN: TOKEN, ...MAILJET } as Env;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the notice that the legal pages changed', () => {
  it('1: refuses a caller with no token, a wrong token, or a Worker holding none', async () => {
    await seed(tenantA());
    await addressFor(tenantA().id, ADDRESS_A);

    for (const [label, header, override] of [
      ['no header', '', undefined],
      ['a wrong token', 'Bearer not-the-token', undefined],
      ['no token configured', `Bearer ${TOKEN}`, { POLICY_NOTICE_TOKEN: '' }],
    ] as const) {
      if (override) env = { ...env, ...override } as Env;
      const response = await call(noticeFor('2026-12-21', header));
      env = { ...TEST_ENV, POLICY_NOTICE_TOKEN: TOKEN, ...MAILJET } as Env;
      expect(response.status, label).toBe(401);
    }

    // Nothing reached the provider and nothing was claimed: a refusal that still
    // mailed would be the guard undone.
    expect(mailjet).not.toHaveBeenCalled();
    expect(await logRows()).toHaveLength(0);
  });

  it('2: answers only a POST, and refuses a version that is not a day', async () => {
    await seed(tenantA());
    const get = await call(
      new Request('https://mcp.example.com/notices/policy', { headers: { authorization: `Bearer ${TOKEN}` } }),
    );
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');

    for (const bad of ['', 'yesterday', '2026-13-45', '21 December 2026', null, 20261221]) {
      const response = await call(noticeFor(bad));
      expect(response.status, String(bad)).toBe(400);
    }
    expect(mailjet).not.toHaveBeenCalled();
  });

  it('3: mails every connected customer once, and a second run mails nobody', async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    await addressFor(a.id, ADDRESS_A);
    await addressFor(b.id, ADDRESS_B);

    const first = await call(noticeFor('2026-12-21'));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ version: '2026-12-21', key: 'policy:2026-12-21', sent: 2, failed: 0 });
    expect(mailjet).toHaveBeenCalledTimes(2);

    const body = String(mailjet.mock.calls[0]?.[1]?.body ?? '');
    // The day in the pages' spelling, and both pages named, each on its own slip.
    expect(body).toContain('21 December 2026');
    expect(body).toContain('https://eisora.syn-forge.com/privacy');
    expect(body).toContain('https://eisora.syn-forge.com/terms');

    const second = await call(noticeFor('2026-12-21'));
    expect(await second.json()).toMatchObject({ duplicate: 2, sent: 0 });
    expect(mailjet).toHaveBeenCalledTimes(2);

    const rows = await logRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.idempotency_key))).toEqual(new Set(['policy:2026-12-21']));
    expect(new Set(rows.map((row) => row.status))).toEqual(new Set(['sent']));
  });

  it('4: a new day is a new notice, and a tenant with no key is not written to', async () => {
    const connected = tenantA();
    const keyless = tenantB({ credential: null });
    await seed(connected);
    await seed(keyless);
    await addressFor(connected.id, ADDRESS_A);
    await addressFor(keyless.id, ADDRESS_B);

    const response = await call(noticeFor('2026-12-21'));
    expect(await response.json()).toMatchObject({ recipients: 1, sent: 1 });
    // The account exists and has an address, and it is not mailed: the notice is
    // about an agreement with somebody who is actually using the product.
    const body = String(mailjet.mock.calls[0]?.[1]?.body ?? '');
    expect(body).toContain(ADDRESS_A);
    expect(body).not.toContain(ADDRESS_B);

    const next = await call(noticeFor('2027-01-15'));
    expect(await next.json()).toMatchObject({ sent: 1, duplicate: 0 });
    const keys = (await logRows()).map((row) => row.idempotency_key);
    expect(keys).toContain('policy:2026-12-21');
    expect(keys).toContain('policy:2027-01-15');
  });

  it('5: a refused send is recorded as failed and does not stop the others', async () => {
    const a = tenantA();
    const b = tenantB();
    await seed(a);
    await seed(b);
    await addressFor(a.id, ADDRESS_A);
    await addressFor(b.id, ADDRESS_B);

    mailjet.mockImplementation(async (_url: unknown, init?: RequestInit) => {
      return String(init?.body ?? '').includes(ADDRESS_A)
        ? new Response('{"Messages":[{"Status":"error"}]}', { status: 200 })
        : new Response(MAILJET_SUCCESS);
    });

    const response = await call(noticeFor('2026-12-21'));
    expect(await response.json()).toMatchObject({ sent: 1, failed: 1 });
    const rows = await logRows();
    expect(rows.find((row) => row.tenant_id === a.id)?.status).toBe('failed');
    expect(rows.find((row) => row.tenant_id === b.id)?.status).toBe('sent');
  });
});
