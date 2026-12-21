import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decide, paidInstantOf, runReconcile, unmatched } from '../scripts/reconcile-donations.mjs';
import { db, resetSchema, seed, tenantA } from './helpers/isolation';

/**
 * Issue #179: `reconcile-donations.mjs`. PayPal is stubbed at global `fetch` (the script reads through
 * `src/paypal.ts`), and the database is the real test D1 with the real migrations, so the guarded
 * `markPaid` statement is the one the webhook uses and not a paraphrase of it. No test reaches PayPal or
 * a deployed database.
 */

const ENV = {
  PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com',
  PAYPAL_CLIENT_ID: 'test-client',
  PAYPAL_CLIENT_SECRET: 'test-secret',
};
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const PAID_AT = '2026-12-01T10:00:09Z';

/** What PayPal answers per invoice id: a body, or a bare HTTP status. */
let answers: Map<string, Record<string, unknown> | number>;
let sql: string[];

function invoiceBody(id: string, status: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status,
    amount: { currency_code: 'USD', value: '2.00' },
    detail: { reference: 'eisora-tenant:tenant-a' },
    payments: { paid_amount: { currency_code: 'USD', value: status === 'PAID' ? '2.00' : '0.00' } },
    ...over,
  };
}

function paidBody(id: string): Record<string, unknown> {
  return invoiceBody(id, 'PAID', {
    payments: {
      paid_amount: { currency_code: 'USD', value: '2.00' },
      transactions: [{ payment_date: PAID_AT, amount: { currency_code: 'USD', value: '2.00' } }],
    },
  });
}

function stubPayPal(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/v1/oauth2/token') return Response.json({ access_token: 'test-access-token' });
      const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const answer = answers.get(id);
      if (typeof answer === 'number')
        return Response.json({ name: 'RESOURCE_NOT_FOUND', debug_id: 'dbg' }, { status: answer });
      if (answer === undefined) return Response.json({ name: 'RESOURCE_NOT_FOUND' }, { status: 404 });
      return Response.json(answer);
    }),
  );
}

/** The script's one door to D1, wrapped so a test can read every statement it sent. */
async function runSql(statement: string): Promise<Record<string, unknown>[]> {
  sql.push(statement);
  const result = await db().prepare(statement).all<Record<string, unknown>>();
  return result.results;
}

async function addInvoice(id: string, over: { amount?: string; createdAt?: number; status?: string } = {}) {
  const createdAt = over.createdAt ?? T0;
  await db()
    .prepare(
      'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(id, 'tenant-a', over.amount ?? '2.00', 'USD', createdAt, createdAt + 86_400_000, over.status ?? 'pending')
    .run();
}

async function addGrant(eventId: string, receivedAt: number, amount = '2.00') {
  await db()
    .prepare(
      "INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at, outcome) VALUES (?, 'INVOICING.INVOICE.PAID', 'tenant-a', ?, ?, 'granted')",
    )
    .bind(eventId, amount, receivedAt)
    .run();
}

async function row(id: string) {
  return db()
    .prepare('SELECT status, paid_at FROM donation_invoices WHERE invoice_id = ?')
    .bind(id)
    .first<{ status: string; paid_at: number | null }>();
}

function run(argv: string[] = []) {
  return runReconcile({ argv, env: ENV, runSql, now: () => T0 + 3_600_000 });
}

beforeEach(async () => {
  await resetSchema();
  await seed(tenantA());
  answers = new Map();
  sql = [];
  vi.unstubAllGlobals();
  stubPayPal();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reconcile-donations', () => {
  it('marks a PAID invoice paid with PayPal’s own paid instant', async () => {
    await addInvoice('INV2-PAID');
    await addGrant('evt-1', T0 + 1_500);
    answers.set('INV2-PAID', paidBody('INV2-PAID'));

    const result = await run(['--apply']);

    expect(result.exitCode).toBe(0);
    expect(await row('INV2-PAID')).toEqual({ status: 'paid', paid_at: Date.parse(PAID_AT) });
    expect(result.stdout).toContain('MARKED   INV2-PAID');
    expect(result.stdout).toContain('before:   pending=1');
    expect(result.stdout).toContain('after:    paid=1');
    expect(result.stdout).not.toContain('MISSING');
  });

  it('leaves a SENT invoice pending and exits 0', async () => {
    await addInvoice('INV2-SENT');
    answers.set('INV2-SENT', invoiceBody('INV2-SENT', 'SENT'));

    const result = await run(['--apply']);

    expect(result.exitCode).toBe(0);
    expect(await row('INV2-SENT')).toEqual({ status: 'pending', paid_at: null });
    expect(result.stdout).toContain('OPEN');
    expect(sql.some((statement) => /^UPDATE/i.test(statement))).toBe(false);
  });

  it('reports CANCELLED as the sweep’s and changes nothing', async () => {
    await addInvoice('INV2-GONE');
    answers.set('INV2-GONE', invoiceBody('INV2-GONE', 'CANCELLED'));

    const result = await run(['--apply']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('left to the expiry sweep');
    expect((await row('INV2-GONE'))?.status).toBe('pending');
  });

  it('treats a 404 as unknown, changes nothing and exits non-zero', async () => {
    await addInvoice('INV2-404');
    answers.set('INV2-404', 404);

    const result = await run(['--apply']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('UNKNOWN  INV2-404');
    expect(await row('INV2-404')).toEqual({ status: 'pending', paid_at: null });
  });

  it('does not stop at one failing row, and still exits non-zero', async () => {
    await addInvoice('INV2-A', { createdAt: T0 });
    await addInvoice('INV2-B', { createdAt: T0 + 60_000 });
    await addGrant('evt-1', T0 + 61_000);
    answers.set('INV2-A', 500);
    answers.set('INV2-B', paidBody('INV2-B'));

    const result = await run(['--apply']);

    expect(result.exitCode).toBe(1);
    expect((await row('INV2-A'))?.status).toBe('pending');
    expect((await row('INV2-B'))?.status).toBe('paid');
  });

  it('lists a paid row with no granted event: the donor paid and the boost is missing', async () => {
    await addInvoice('INV2-LOST');
    answers.set('INV2-LOST', paidBody('INV2-LOST'));

    const result = await run(['--apply']);

    expect((await row('INV2-LOST'))?.status).toBe('paid');
    expect(result.stdout).toContain('NO granted donation event');
    expect(result.stdout).toContain('INV2-LOST  tenant=tenant-a  amount=2.00: the donor paid and the boost is MISSING');
  });

  it('does not let one grant satisfy two invoices of the same amount', async () => {
    await addInvoice('INV2-ONE', { createdAt: T0 });
    await addInvoice('INV2-TWO', { createdAt: T0 + 10_000 });
    await addGrant('evt-1', T0 + 11_000);
    answers.set('INV2-ONE', paidBody('INV2-ONE'));
    answers.set('INV2-TWO', paidBody('INV2-TWO'));

    const result = await run(['--apply']);

    expect(result.stdout).toContain('1 row(s) just marked paid have NO granted donation event');
    expect(result.stdout).toContain('!!  INV2-TWO');
    expect(result.stdout).not.toContain('!!  INV2-ONE');
  });

  it('ignores a grant outside the invoice’s lifetime', async () => {
    await addInvoice('INV2-LATE');
    await addGrant('evt-old', T0 - 86_400_000);
    answers.set('INV2-LATE', paidBody('INV2-LATE'));

    const result = await run(['--apply']);

    expect(result.stdout).toContain('!!  INV2-LATE');
  });

  it('writes nothing without --apply, and says what it would do', async () => {
    await addInvoice('INV2-DRY');
    answers.set('INV2-DRY', paidBody('INV2-DRY'));

    const result = await run();

    expect(result.exitCode).toBe(0);
    expect(await row('INV2-DRY')).toEqual({ status: 'pending', paid_at: null });
    expect(sql.every((statement) => /^SELECT/i.test(statement))).toBe(true);
    expect(result.stdout).toContain('DRY RUN');
    expect(result.stdout).toContain('would mark paid');
    expect(result.stdout).toContain('would be marked paid have NO granted donation event');
    expect(result.stdout).toContain('after:    (unchanged: dry run)');
  });

  it('never builds a boost: the only write is the guarded markPaid, and tenants stay untouched', async () => {
    await addInvoice('INV2-NOBOOST');
    answers.set('INV2-NOBOOST', paidBody('INV2-NOBOOST'));
    const boostBefore = await db().prepare('SELECT boost_until FROM tenants WHERE id = ?').bind('tenant-a').first();

    await run(['--apply']);

    const writes = sql.filter((statement) => !/^SELECT/i.test(statement));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toBe(
      "UPDATE donation_invoices SET status = 'paid', paid_at = 1796119209000 WHERE invoice_id = 'INV2-NOBOOST' AND status = 'pending'",
    );
    expect(sql.join('\n')).not.toMatch(/boost_until|UPDATE tenants|INSERT INTO donation_events/i);
    expect(await db().prepare('SELECT boost_until FROM tenants WHERE id = ?').bind('tenant-a').first()).toEqual(
      boostBefore,
    );
  });

  it('leaves a row already paid by the webhook alone: the guard is the statement’s own', async () => {
    await addInvoice('INV2-RACE', { status: 'paid' });
    answers.set('INV2-RACE', paidBody('INV2-RACE'));

    const result = await run(['--apply']);

    expect(result.stdout).toContain('pending rows in scope: 0');
    expect(sql.some((statement) => /^UPDATE/i.test(statement))).toBe(false);
  });

  it('narrows by tenant and by --since', async () => {
    await addInvoice('INV2-OLD', { createdAt: T0 - 10 * 86_400_000 });
    await addInvoice('INV2-NEW', { createdAt: T0 });
    answers.set('INV2-NEW', invoiceBody('INV2-NEW', 'SENT'));

    const result = await run(['--since', '2026-11-25', '--tenant', 'tenant-a']);

    expect(result.stdout).toContain('pending rows in scope: 1');
    expect(result.stdout).toContain('INV2-NEW');
    expect(result.stdout).not.toContain('INV2-OLD');
  });

  it('refuses without credentials or with a host that is not PayPal, before reading anything', async () => {
    const noSecret = await runReconcile({ argv: [], env: { ...ENV, PAYPAL_CLIENT_SECRET: '' }, runSql });
    const badHost = await runReconcile({ argv: [], env: { ...ENV, PAYPAL_API_BASE: 'https://evil.example' }, runSql });
    const badFlag = await runReconcile({ argv: ['--force'], env: ENV, runSql });

    expect([noSecret.exitCode, badHost.exitCode, badFlag.exitCode]).toEqual([2, 2, 2]);
    expect(sql).toEqual([]);
    expect(`${noSecret.stdout}${noSecret.stderr}`).not.toContain('test-secret');
  });
});

describe('the pure decisions', () => {
  const stored = { invoiceId: 'INV2-X', tenantId: 'tenant-a', amount: '2.00', createdAt: T0, expiresAt: null };

  it('never marks a PAID invoice that is not paid in full, or one naming another tenant', () => {
    const partial = invoiceBody('INV2-X', 'PAID', { payments: { paid_amount: { value: '1.00' } } });
    expect(decide(partial, stored).kind).toBe('open');
    const other = paidBody('INV2-X');
    other.detail = { reference: 'eisora-tenant:tenant-b' };
    expect(decide(other, stored).kind).toBe('unknown');
    expect(decide(invoiceBody('INV2-X', 'REFUNDED'), stored).kind).toBe('unknown');
  });

  it('reads the newest payment date, in either payments shape, or null', () => {
    expect(paidInstantOf(paidBody('x'))).toBe(Date.parse(PAID_AT));
    expect(paidInstantOf({ payments: [{ payment_date: '2026-12-02' }, { payment_date: '2026-12-01' }] })).toBe(
      Date.parse('2026-12-02'),
    );
    expect(paidInstantOf({ payments: { paid_amount: { value: '2.00' } } })).toBeNull();
  });

  it('hands each delivery to one invoice, oldest first', () => {
    const invoices = [
      { invoiceId: 'a', createdAt: 1, until: 100 },
      { invoiceId: 'b', createdAt: 2, until: 100 },
    ];
    expect([...unmatched(invoices, [5])]).toEqual(['b']);
    expect([...unmatched(invoices, [5, 6])]).toEqual([]);
    expect([...unmatched(invoices, [500])].sort()).toEqual(['a', 'b']);
  });
});
