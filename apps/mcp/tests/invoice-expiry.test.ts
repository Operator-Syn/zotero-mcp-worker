import { DONATION_INVOICE_TTL_MS } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import wranglerConfig from '../wrangler.jsonc?raw';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issue #182: the Worker's Cron Trigger. `scheduled` cancels expired pending donation invoices in PayPal
 * and only then marks the row `cancelled`; a refusal leaves the row pending; a paid or reversed row is
 * never a candidate; one failing row does not lose the batch. PayPal is stubbed at global `fetch`.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const CONTROLLER = { scheduledTime: Date.now(), cron: '*/15 * * * *', noRetry() {} } as ScheduledController;
const ENV = TEST_ENV as unknown as Env;
const EXPIRED_AT = Date.now() - 60_000;

/** What the stub answers per invoice: the cancel status, and the status a read-back reports. */
interface Behaviour {
  cancel: number;
  read?: string;
}

let behaviour: Map<string, Behaviour>;
let cancelled: string[];
let reads: string[];

function stubPayPal(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? 'GET';
      if (url.pathname === '/v1/oauth2/token') return Response.json({ access_token: 'test-access-token' });

      const match = /^\/v2\/invoicing\/invoices\/([^/]+)(\/cancel)?$/.exec(url.pathname);
      if (match?.[1] !== undefined) {
        const id = decodeURIComponent(match[1]);
        const plan = behaviour.get(id) ?? { cancel: 204 };
        if (match[2] !== undefined && method === 'POST') {
          cancelled.push(id);
          if (plan.cancel === 204) return new Response(null, { status: 204 });
          return Response.json({ name: 'INVALID_INVOICE_STATUS', debug_id: `debug-${id}` }, { status: plan.cancel });
        }
        if (method === 'GET') {
          reads.push(id);
          return Response.json({ id, status: plan.read ?? 'SENT' });
        }
      }
      throw new Error(`unexpected PayPal request: ${method} ${url.href}`);
    }),
  );
}

async function seedInvoice(
  id: string,
  status: 'pending' | 'paid' | 'reversed' | 'cancelled',
  expiresAt: number | null,
): Promise<void> {
  await db()
    .prepare(
      'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(id, 'tenant-x', '2.00', expiresAt === null ? 0 : expiresAt - DONATION_INVOICE_TTL_MS, status, expiresAt)
    .run();
}

async function statusOf(id: string): Promise<string | undefined> {
  const row = await db()
    .prepare('SELECT status FROM donation_invoices WHERE invoice_id = ?')
    .bind(id)
    .first<{ status: string }>();
  return row?.status;
}

async function sweep(): Promise<void> {
  await worker.scheduled(CONTROLLER, ENV, CTX);
}

beforeEach(async () => {
  await resetSchema();
  behaviour = new Map();
  cancelled = [];
  reads = [];
  vi.unstubAllGlobals();
  stubPayPal();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the invoice sweep (#182)', () => {
  it('marks an expired pending row cancelled when PayPal cancels it', async () => {
    await seedInvoice('EXP-1', 'pending', EXPIRED_AT);

    await sweep();

    expect(cancelled).toEqual(['EXP-1']);
    await expect(statusOf('EXP-1')).resolves.toBe('cancelled');
  });

  it('leaves the row pending when PayPal refuses, and a later pass finishes it', async () => {
    await seedInvoice('EXP-2', 'pending', EXPIRED_AT);
    behaviour.set('EXP-2', { cancel: 500 });
    await sweep();
    await expect(statusOf('EXP-2')).resolves.toBe('pending');

    behaviour.set('EXP-2', { cancel: 204 });
    await sweep();
    await expect(statusOf('EXP-2')).resolves.toBe('cancelled');
  });

  it('a 422 or 404 is not taken as cancelled unless PayPal reads the invoice CANCELLED', async () => {
    await seedInvoice('GONE-PAID', 'pending', EXPIRED_AT);
    await seedInvoice('GONE-CANCELLED', 'pending', EXPIRED_AT + 1);
    await seedInvoice('GONE-404', 'pending', EXPIRED_AT + 2);
    behaviour.set('GONE-PAID', { cancel: 422, read: 'PAID' });
    behaviour.set('GONE-CANCELLED', { cancel: 422, read: 'CANCELLED' });
    behaviour.set('GONE-404', { cancel: 404, read: 'SENT' });

    await sweep();

    await expect(statusOf('GONE-PAID')).resolves.toBe('pending');
    await expect(statusOf('GONE-CANCELLED')).resolves.toBe('cancelled');
    await expect(statusOf('GONE-404')).resolves.toBe('pending');
  });

  it('never sweeps a paid, reversed, cancelled or still-live row: PayPal is not even asked', async () => {
    await seedInvoice('PAID', 'paid', null);
    await seedInvoice('REV', 'reversed', null);
    await seedInvoice('CAN', 'cancelled', null);
    await seedInvoice('LIVE', 'pending', Date.now() + 60_000);

    await sweep();

    expect(cancelled).toEqual([]);
    expect(await Promise.all(['PAID', 'REV', 'CAN', 'LIVE'].map(statusOf))).toEqual([
      'paid',
      'reversed',
      'cancelled',
      'pending',
    ]);
  });

  it('a payment that lands after the select wins: the guarded write moves nothing', async () => {
    await seedInvoice('RACE', 'pending', EXPIRED_AT);
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await original(input, init);
      if (String(input).endsWith('/RACE/cancel')) {
        await db().prepare("UPDATE donation_invoices SET status = 'paid' WHERE invoice_id = 'RACE'").run();
      }
      return response;
    });

    await sweep();

    await expect(statusOf('RACE')).resolves.toBe('paid');
  });

  it('one failing row does not lose the batch', async () => {
    await seedInvoice('A', 'pending', EXPIRED_AT);
    await seedInvoice('B', 'pending', EXPIRED_AT + 1);
    await seedInvoice('C', 'pending', EXPIRED_AT + 2);
    behaviour.set('B', { cancel: 500 });

    await sweep();

    expect(await Promise.all(['A', 'B', 'C'].map(statusOf))).toEqual(['cancelled', 'pending', 'cancelled']);
  });

  it('takes at most 50 rows a pass, oldest first', async () => {
    for (let n = 0; n < 53; n += 1) await seedInvoice(`BULK-${String(n).padStart(2, '0')}`, 'pending', EXPIRED_AT + n);

    await sweep();

    expect(cancelled).toHaveLength(50);
    expect(cancelled[0]).toBe('BULK-00');
    await expect(statusOf('BULK-52')).resolves.toBe('pending');
  });

  it('a sweep with nothing expired makes no PayPal call at all', async () => {
    await sweep();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('closes an expired reserve: row without calling PayPal (#227)', async () => {
    const id = 'reserve:0123456789abcdef0123456789abcdef';
    await seedInvoice(id, 'pending', EXPIRED_AT);

    await sweep();

    await expect(statusOf(id)).resolves.toBe('cancelled');
    expect(cancelled).toEqual([]);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it('a real invoice id past its expiry still goes through the PayPal path (#227)', async () => {
    await seedInvoice('REAL-1', 'pending', EXPIRED_AT);

    await sweep();

    expect(cancelled).toEqual(['REAL-1']);
    await expect(statusOf('REAL-1')).resolves.toBe('cancelled');
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalled();
  });
});

describe('configuration', () => {
  it('wrangler.jsonc declares the one cron, every fifteen minutes', () => {
    expect(wranglerConfig).toMatch(/"crons"\s*:\s*\[\s*"\*\/15 \* \* \* \*"\s*\]/);
    expect(wranglerConfig.match(/"crons"/g)).toHaveLength(1);
  });
});
