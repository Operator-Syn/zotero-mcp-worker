import { env as testEnv } from 'cloudflare:test';
import { ACCOUNT_DELETION_GRACE_MS, AccountDeletionRepository, TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { purgeDueAccountDeletions } from '../src/account-deletion';
import { PENDING_DELETION_REFUSAL } from '../src/connect';
import worker from '../src/index';
import { db, resetSchema, seed, TEST_ENV, tenantA } from './helpers/isolation';

/**
 * Account deletion on the MCP Worker (issue #324): the request route ends every session and connected agent, the
 * pending shape and refusals, cancel, and the cron purge (including a failed RPC or R2 leaving the account due).
 */

const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const SESSION_ONE = 'session-device-one-0000000000000000';
const SESSION_TWO = 'session-device-two-0000000000000000';
const SESSION_PENDING = 'session-pending-000000000000000000';

interface StubSession {
  accountId: number;
  pending: boolean;
}

interface StubCalls {
  revoked: number[];
  ended: number[];
  cleared: number[];
}

function stubEnv(
  sessions: Map<string, StubSession>,
  options: { revokeThrows?: boolean; mailjet?: boolean } = {},
): { env: Env; calls: StubCalls } {
  const calls: StubCalls = { revoked: [], ended: [], cleared: [] };
  const auth = {
    validateConnectSession: async (id: string) => {
      const session = sessions.get(id);
      if (session === undefined) return null;
      const row = await db()
        .prepare('SELECT deletion_requested_at FROM accounts WHERE id = ?')
        .bind(session.accountId)
        .first<{ deletion_requested_at: number | null }>();
      if (row !== null && row.deletion_requested_at !== null && !session.pending) return null;
      return { accountId: session.accountId };
    },
    endConnectSession: async (id: string) => {
      sessions.delete(id);
    },
    revokeAccountGrants: async (accountId: number) => {
      if (options.revokeThrows === true) throw new Error('auth down');
      calls.revoked.push(accountId);
      return 1;
    },
    endAccountSessions: async (accountId: number) => {
      calls.ended.push(accountId);
      for (const [id, session] of sessions) if (session.accountId === accountId) sessions.delete(id);
    },
    clearAccountPending: async (accountId: number) => {
      calls.cleared.push(accountId);
    },
  };
  return {
    env: {
      ...(TEST_ENV as unknown as Record<string, unknown>),
      AUTH: auth,
      ...(options.mailjet === true
        ? { MAILJET_API_KEY: 'mj-test-api-key', MAILJET_SECRET_KEY: 'mj-test-secret-key' }
        : {}),
    } as unknown as Env,
    calls,
  };
}

function request(path: string, method: string, cookie: string | null, body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = `connect_session=${cookie}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(new URL(path, RESOURCE), {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function accountIdForTenant(tenantId: string): Promise<number> {
  const row = await db()
    .prepare('SELECT account_id FROM tenants WHERE id = ?')
    .bind(tenantId)
    .first<{ account_id: number }>();
  if (row === null) throw new Error(`no account for ${tenantId}`);
  return row.account_id;
}

async function setEmail(accountId: number, email: string): Promise<void> {
  await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind(email, accountId).run();
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await db()
    .prepare(sql)
    .bind(...binds)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

function bucket(): R2Bucket {
  return (testEnv as unknown as Env).PDF_BUCKET;
}

function withBucket(envValue: Env, replacement: R2Bucket): Env {
  return new Proxy(envValue, {
    get(target, property) {
      if (property === 'PDF_BUCKET') return replacement;
      return Reflect.get(target, property);
    },
  });
}

function refusingBucket(): R2Bucket {
  return new Proxy(bucket(), {
    get(target, property) {
      if (property === 'list' || property === 'delete') {
        return async () => {
          throw new Error('R2 refused');
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

beforeEach(async () => {
  await resetSchema();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('requesting and cancelling account deletion (issue #324)', () => {
  it('records the 7-day schedule, revokes every agent and logs out another device at once, keeping the key and money rows', async () => {
    await seed(tenantA({ credential: 'plain' }));
    const accountId = await accountIdForTenant('tenant-a');
    await setEmail(accountId, 'reader@example.com');
    await new TenantsRepository(db()).createAccessToken({
      tenantId: 'tenant-a',
      tokenHash: `self-service-hash`,
      id: '0123456789abcdef',
      label: 'assistant',
    });
    await db().batch([
      db()
        .prepare('INSERT INTO usage_daily (tenant_id, day, weight) VALUES (?, ?, ?)')
        .bind('tenant-a', '2026-12-25', 4),
      db()
        .prepare(
          'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('inv-1', 'tenant-a', '25.00', 1000, 'paid'),
    ]);

    const sessions = new Map<string, StubSession>([
      [SESSION_ONE, { accountId, pending: false }],
      [SESSION_TWO, { accountId, pending: false }],
    ]);
    const { env, calls } = stubEnv(sessions);
    const before = Date.now();
    const response = await worker.fetch(request('/connect/account/deletion', 'POST', SESSION_ONE), env, CTX);
    const after = Date.now();

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      pendingDeletion: boolean;
      requestedAt: string;
      scheduledFor: string;
    };
    expect(body.pendingDeletion).toBe(true);
    const requested = Date.parse(body.requestedAt);
    const scheduled = Date.parse(body.scheduledFor);
    expect(requested).toBeGreaterThanOrEqual(before);
    expect(requested).toBeLessThanOrEqual(after);
    expect(scheduled - requested).toBe(ACCOUNT_DELETION_GRACE_MS);
    expect(response.headers.get('set-cookie')).toContain('connect_session=;');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');

    // The other device's session is ended and its state call is 401; both revocation RPCs ran for the account.
    expect(sessions.has(SESSION_TWO)).toBe(false);
    expect(calls.revoked).toEqual([accountId]);
    expect(calls.ended).toEqual([accountId]);
    const otherDevice = await worker.fetch(request('/connect/state', 'GET', SESSION_TWO), env, CTX);
    expect(otherDevice.status).toBe(401);

    // Access tokens are gone; the key, tenant, usage and payment rows are untouched until the purge.
    await expect(count('SELECT COUNT(*) AS count FROM tenant_tokens WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM zotero_credentials WHERE tenant_id = ?', 'tenant-a'),
    ).resolves.toBe(1);
    await expect(count('SELECT COUNT(*) AS count FROM tenants WHERE id = ?', 'tenant-a')).resolves.toBe(1);
    await expect(count('SELECT COUNT(*) AS count FROM usage_daily WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(1);
    await expect(count('SELECT COUNT(*) AS count FROM donation_invoices WHERE invoice_id = ?', 'inv-1')).resolves.toBe(
      1,
    );
    const account = await db()
      .prepare('SELECT deletion_requested_at, deletion_scheduled_for FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ deletion_requested_at: number; deletion_scheduled_for: number }>();
    expect(account).toEqual({ deletion_requested_at: requested, deletion_scheduled_for: scheduled });

    // A later sign-in during the grace period gets a pending session; a repeat request keeps the same schedule.
    sessions.set(SESSION_PENDING, { accountId, pending: true });
    const repeat = await worker.fetch(request('/connect/account/deletion', 'POST', SESSION_PENDING), env, CTX);
    expect(repeat.status).toBe(200);
    await expect(repeat.json()).resolves.toEqual(body);
    const stored = await db()
      .prepare('SELECT deletion_requested_at, deletion_scheduled_for FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ deletion_requested_at: number; deletion_scheduled_for: number }>();
    expect(stored).toEqual({ deletion_requested_at: requested, deletion_scheduled_for: scheduled });
  });

  it('shows the pending state, refuses every other Connect route with 403, and lets Cancel restore normal state', async () => {
    await seed(tenantA({ credential: null }));
    const accountId = await accountIdForTenant('tenant-a');
    await setEmail(accountId, 'reader@example.com');
    const requestedAt = 1_800_000_000_000;
    const scheduledFor = requestedAt + ACCOUNT_DELETION_GRACE_MS;
    await new AccountDeletionRepository(db()).request(accountId, requestedAt);
    await db().prepare('DELETE FROM tenant_tokens WHERE tenant_id = ?').bind('tenant-a').run();

    const sessions = new Map<string, StubSession>([[SESSION_PENDING, { accountId, pending: true }]]);
    const { env, calls } = stubEnv(sessions);

    const state = await worker.fetch(request('/connect/state', 'GET', SESSION_PENDING), env, CTX);
    expect(state.status).toBe(200);
    const pendingBody = (await state.json()) as Record<string, unknown>;
    expect(pendingBody).toMatchObject({
      account: { email: 'reader@example.com' },
      connected: false,
      pendingDeletion: true,
      requestedAt: new Date(requestedAt).toISOString(),
      scheduledFor: new Date(scheduledFor).toISOString(),
      permissions: null,
      libraries: [],
    });

    const refused: [string, string, unknown?][] = [
      ['/connect/key', 'POST', { key: 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W' }],
      ['/connect/usage', 'GET'],
      ['/connect/tokens', 'GET'],
      ['/connect/tokens/create', 'POST', { label: 'x' }],
      ['/connect/tokens/revoke', 'POST', { id: '0123456789abcdef' }],
      ['/connect/disconnect', 'POST'],
      ['/connect/donate', 'POST', { amount: '5.00', idempotencyKey: '3f2b8c1e-9a4d-4e7b-8c21-5d6e7f809a1b' }],
      ['/connect/donate/redeem', 'POST', { code: 'AAAA-BBBB-CCCC-DDDD' }],
      ['/connect/payments', 'GET'],
      ['/connect/payments/inv-1', 'GET'],
    ];
    for (const [path, method, body] of refused) {
      const response = await worker.fetch(request(path, method, SESSION_PENDING, body), env, CTX);
      expect(response.status, `${method} ${path}`).toBe(403);
      await expect(response.json(), `${method} ${path}`).resolves.toEqual({ error: PENDING_DELETION_REFUSAL });
    }

    // Signing out from the pending notice still works.
    const signOut = await worker.fetch(request('/connect/signout', 'POST', SESSION_PENDING), env, CTX);
    expect(signOut.status).toBe(200);
    expect(sessions.has(SESSION_PENDING)).toBe(false);

    // A fresh pending sign-in cancels; both columns and the marker clear, and the old token row stays deleted.
    sessions.set(SESSION_PENDING, { accountId, pending: true });
    const cancel = await worker.fetch(request('/connect/account/deletion', 'DELETE', SESSION_PENDING), env, CTX);
    expect(cancel.status).toBe(200);
    await expect(cancel.json()).resolves.toEqual({ pendingDeletion: false });
    expect(calls.cleared).toEqual([accountId]);
    expect(calls.revoked).toEqual([]);
    const cleared = await db()
      .prepare('SELECT deletion_requested_at, deletion_scheduled_for FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ deletion_requested_at: number | null; deletion_scheduled_for: number | null }>();
    expect(cleared).toEqual({ deletion_requested_at: null, deletion_scheduled_for: null });
    await expect(count('SELECT COUNT(*) AS count FROM tenant_tokens WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);

    const restored = await worker.fetch(request('/connect/state', 'GET', SESSION_PENDING), env, CTX);
    expect(restored.status).toBe(200);
    const restoredBody = (await restored.json()) as Record<string, unknown>;
    expect(restoredBody.pendingDeletion).toBeUndefined();
    expect(restoredBody).toMatchObject({
      account: { email: 'reader@example.com' },
      connected: false,
    });
  });
});

describe('the farewell email (#334)', () => {
  const MAILJET_SUCCESS = {
    Messages: [{ Status: 'success', To: [{ Email: 'reader@example.com', MessageID: 1, MessageUUID: 'u' }] }],
  };
  const FIXED_NOW = Date.parse('2026-12-25T12:34:56.000Z');

  it('sends one warm mail after revocation and treats a repeat as a duplicate, never a cancel', async () => {
    await seed(tenantA({ credential: null }));
    const accountId = await accountIdForTenant('tenant-a');
    await setEmail(accountId, 'reader@example.com');
    const sessions = new Map<string, StubSession>([[SESSION_ONE, { accountId, pending: false }]]);
    const { env } = stubEnv(sessions, { mailjet: true });
    const mailjet = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json(MAILJET_SUCCESS),
    );
    vi.stubGlobal('fetch', mailjet);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIXED_NOW));

    const response = await worker.fetch(request('/connect/account/deletion', 'POST', SESSION_ONE), env, CTX);
    expect(response.status).toBe(200);
    expect(mailjet).toHaveBeenCalledTimes(1);
    const [, init] = mailjet.mock.calls[0] ?? [];
    const sent = JSON.parse(String(init?.body ?? '{}')) as {
      Messages: { Subject: string; TextPart: string }[];
    };
    expect(sent.Messages[0]?.Subject).toBe('Your Eisora account is scheduled for deletion');
    expect(sent.Messages[0]?.TextPart).toContain('1 January 2027');
    expect(sent.Messages[0]?.TextPart).toContain('We’re sorry to see you go.');
    expect(sent.Messages[0]?.TextPart).toContain('Cancel deletion');

    const row = await db()
      .prepare('SELECT tenant_id, template, idempotency_key, recipient, status FROM email_log WHERE template = ?')
      .bind('farewell')
      .first<{ tenant_id: string; template: string; idempotency_key: string; recipient: string; status: string }>();
    expect(row).toEqual({
      tenant_id: `account:${accountId}`,
      template: 'farewell',
      idempotency_key: `farewell:${FIXED_NOW}`,
      recipient: 'reader@example.com',
      status: 'sent',
    });

    sessions.set(SESSION_PENDING, { accountId, pending: true });
    const repeat = await worker.fetch(request('/connect/account/deletion', 'POST', SESSION_PENDING), env, CTX);
    expect(repeat.status).toBe(200);
    expect(mailjet).toHaveBeenCalledTimes(1);
    await expect(count('SELECT COUNT(*) AS count FROM email_log WHERE template = ?', 'farewell')).resolves.toBe(1);

    // The repeat also ends the pending session; a fresh pending sign-in reaches Cancel.
    sessions.set(SESSION_PENDING, { accountId, pending: true });
    const cancel = await worker.fetch(request('/connect/account/deletion', 'DELETE', SESSION_PENDING), env, CTX);
    expect(cancel.status).toBe(200);
    expect(mailjet).toHaveBeenCalledTimes(1);
  });

  it('sends nothing while revocation fails, then sends once on the successful retry', async () => {
    await seed(tenantA({ credential: null }));
    const accountId = await accountIdForTenant('tenant-a');
    await setEmail(accountId, 'reader@example.com');
    const sessions = new Map<string, StubSession>([[SESSION_ONE, { accountId, pending: false }]]);
    const failing = stubEnv(sessions, { revokeThrows: true, mailjet: true }).env;
    const mailjet = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json(MAILJET_SUCCESS),
    );
    vi.stubGlobal('fetch', mailjet);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIXED_NOW));

    const failed = await worker.fetch(request('/connect/account/deletion', 'POST', SESSION_ONE), failing, CTX);
    expect(failed.status).toBe(502);
    expect(mailjet).not.toHaveBeenCalled();
    await expect(count("SELECT COUNT(*) AS count FROM email_log WHERE template = 'farewell'")).resolves.toBe(0);

    // The account is now pending; the retry uses the pending session a fresh sign-in creates.
    sessions.set(SESSION_PENDING, { accountId, pending: true });
    const working = stubEnv(sessions, { mailjet: true }).env;
    const retry = await worker.fetch(request('/connect/account/deletion', 'POST', SESSION_PENDING), working, CTX);
    expect(retry.status).toBe(200);
    expect(mailjet).toHaveBeenCalledTimes(1);
    await expect(count("SELECT COUNT(*) AS count FROM email_log WHERE template = 'farewell'")).resolves.toBe(1);
  });
});

describe('the scheduled purge (issue #324)', () => {
  async function seedDueAccount(): Promise<{
    accountId: number;
    requestedAt: number;
    scheduledFor: number;
    r2Key: string;
  }> {
    await seed(tenantA());
    const accountId = await accountIdForTenant('tenant-a');
    await setEmail(accountId, 'reader@example.com');
    await db().batch([
      db()
        .prepare('INSERT INTO usage_daily (tenant_id, day, weight) VALUES (?, ?, ?)')
        .bind('tenant-a', '2026-12-25', 4),
      db().prepare('INSERT INTO usage_rate (tenant_id, tokens, updated_at) VALUES (?, ?, ?)').bind('tenant-a', 2, 1000),
      db()
        .prepare(
          'INSERT INTO usage_notices (tenant_id, kind, threshold, cycle_key, announced_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('tenant-a', 'usage', 50, '2026-12-25', 1000),
      db()
        .prepare(
          'INSERT INTO file_links (token_hash, tenant_id, object_key, filename, expires_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('link-hash', 'tenant-a', 'tenants/tenant-a/pdfs/a.pdf', 'a.pdf', 1000),
      db()
        .prepare('INSERT INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind('session-hash', accountId, 1000, 9999999999),
      db()
        .prepare(
          'INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind('tenant-a', 'key-added', 'k', 'reader@example.com', 'sent', 1000),
      db()
        .prepare(
          'INSERT INTO email_log (tenant_id, template, idempotency_key, recipient, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(`account:${accountId}`, 'welcome', 'w', 'reader@example.com', 'sent', 1000),
      db()
        .prepare(
          'INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind('kofi-linked', 'm1', 'Donation', '5.00', 'USD', 'reader@example.com', 'Reader', 1000, 'pending'),
      db()
        .prepare(
          'INSERT INTO kofi_donations (kofi_transaction_id, message_id, type, amount, currency, email, from_name, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind('kofi-other', 'm2', 'Donation', '2.00', 'USD', 'other@example.com', 'Other', 1000, 'pending'),
      db()
        .prepare(
          'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, created_at, status) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('inv-1', 'tenant-a', '25.00', 1000, 'paid'),
      db()
        .prepare(
          'INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind('evt-1', 'PAYMENT.SALE.COMPLETED', 'tenant-a', '25.00', 1000, 'granted'),
      db()
        .prepare(
          'INSERT INTO donation_codes (code_hash, amount, created_at, redeemed_at, redeemed_tenant_id) VALUES (?, ?, ?, ?, ?)',
        )
        .bind('spent-code', '15.00', 1000, 2000, 'tenant-a'),
      db()
        .prepare('INSERT INTO donation_codes (code_hash, amount, created_at) VALUES (?, ?, ?)')
        .bind('open-code', '20.00', 1000),
      db()
        .prepare(
          "INSERT INTO audit_events (tenant_id, actor_kind, actor_id, action, field, event_id, amount, at) VALUES (?, 'account', ?, 'donation_received', 'donation', ?, ?, ?)",
        )
        .bind('tenant-a', String(accountId), 'evt-1', '25.00', 1000),
    ]);
    const requestedAt = 1_800_000_000_000;
    const scheduledFor = requestedAt + ACCOUNT_DELETION_GRACE_MS;
    await new AccountDeletionRepository(db()).request(accountId, requestedAt);
    const r2Key = 'tenants/tenant-a/pdfs/group-1/ATTACHMENT/a.pdf';
    await bucket().put(r2Key, new TextEncoder().encode('%PDF-1.7\nfixture\n%%EOF\n'));
    return { accountId, requestedAt, scheduledFor, r2Key };
  }

  it('does nothing before the due instant, then deletes personal data and R2 copies and scrubs kept rows under one placeholder', async () => {
    const { accountId, scheduledFor, r2Key } = await seedDueAccount();
    const sessions = new Map<string, StubSession>();
    const { env, calls } = stubEnv(sessions);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(scheduledFor - 1000));
    await worker.scheduled({} as ScheduledController, env, CTX);
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(1);
    expect(calls.revoked).toEqual([]);
    expect(await bucket().head(r2Key)).not.toBeNull();

    vi.setSystemTime(new Date(scheduledFor));
    await worker.scheduled({} as ScheduledController, env, CTX);

    expect(calls.revoked).toEqual([accountId]);
    expect(calls.ended).toEqual([accountId]);
    expect(calls.cleared).toEqual([accountId]);
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?', accountId)).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM zotero_credentials WHERE tenant_id = ?', 'tenant-a'),
    ).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM tenant_tokens WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM usage_daily WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM usage_rate WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM usage_notices WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    await expect(
      count('SELECT COUNT(*) AS count FROM tenant_admissions WHERE tenant_id = ?', 'tenant-a'),
    ).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM connect_sessions WHERE account_id = ?', accountId)).resolves.toBe(
      0,
    );
    await expect(count('SELECT COUNT(*) AS count FROM file_links WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    expect(await bucket().head(r2Key)).toBeNull();

    const logs = await db()
      .prepare('SELECT tenant_id, recipient FROM email_log')
      .all<{ tenant_id: string; recipient: string }>();
    expect(logs.results.length).toBe(2);
    const placeholder = logs.results[0]?.tenant_id ?? '';
    expect(placeholder).toMatch(/^deleted-user-[0-9a-f]{16}$/);
    for (const row of logs.results) expect(row).toEqual({ tenant_id: placeholder, recipient: placeholder });

    const kofi = await db()
      .prepare(
        'SELECT kofi_transaction_id, email, from_name, amount, outcome FROM kofi_donations ORDER BY kofi_transaction_id',
      )
      .all<{ kofi_transaction_id: string; email: string; from_name: string | null; amount: string; outcome: string }>();
    expect(kofi.results).toEqual([
      { kofi_transaction_id: 'kofi-linked', email: placeholder, from_name: null, amount: '5.00', outcome: 'pending' },
      {
        kofi_transaction_id: 'kofi-other',
        email: 'other@example.com',
        from_name: 'Other',
        amount: '2.00',
        outcome: 'pending',
      },
    ]);

    const invoice = await db()
      .prepare('SELECT tenant_id, amount, status FROM donation_invoices WHERE invoice_id = ?')
      .bind('inv-1')
      .first<{ tenant_id: string; amount: string; status: string }>();
    expect(invoice).toEqual({ tenant_id: placeholder, amount: '25.00', status: 'paid' });

    const event = await db()
      .prepare('SELECT tenant_id, amount, outcome FROM donation_events WHERE event_id = ?')
      .bind('evt-1')
      .first<{ tenant_id: string | null; amount: string; outcome: string }>();
    expect(event).toEqual({ tenant_id: null, amount: '25.00', outcome: 'granted' });

    const spent = await db()
      .prepare('SELECT redeemed_tenant_id, amount, redeemed_at FROM donation_codes WHERE code_hash = ?')
      .bind('spent-code')
      .first<{ redeemed_tenant_id: string | null; amount: string; redeemed_at: number }>();
    expect(spent).toEqual({ redeemed_tenant_id: null, amount: '15.00', redeemed_at: 2000 });
    const open = await db()
      .prepare('SELECT redeemed_at, amount FROM donation_codes WHERE code_hash = ?')
      .bind('open-code')
      .first<{ redeemed_at: number | null; amount: string }>();
    expect(open).toEqual({ redeemed_at: null, amount: '20.00' });

    const audit = await db()
      .prepare('SELECT tenant_id, actor_kind, actor_id, action, field, event_id, amount FROM audit_events')
      .first<{
        tenant_id: string;
        actor_kind: string;
        actor_id: string;
        action: string;
        field: string;
        event_id: string;
        amount: string;
      }>();
    expect(audit).toEqual({
      tenant_id: placeholder,
      actor_kind: 'system',
      actor_id: placeholder,
      action: 'donation_received',
      field: 'donation',
      event_id: 'evt-1',
      amount: '25.00',
    });
  });

  it('leaves the account due when the auth RPC or R2 fails, and a retry purges it', async () => {
    const { accountId, scheduledFor, r2Key } = await seedDueAccount();
    const sessions = new Map<string, StubSession>();

    // 1. The auth revocation fails: nothing is deleted, the account stays due.
    const failingAuth = stubEnv(sessions, { revokeThrows: true });
    await expect(purgeDueAccountDeletions(failingAuth.env, scheduledFor)).resolves.toEqual({ purged: 0, failed: 1 });
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(1);
    await expect(count('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?', accountId)).resolves.toBe(1);
    await expect(
      count('SELECT COUNT(*) AS count FROM zotero_credentials WHERE tenant_id = ?', 'tenant-a'),
    ).resolves.toBe(1);
    expect(await bucket().head(r2Key)).not.toBeNull();

    // 2. R2 refuses: still nothing in D1 is deleted, the account stays due.
    const workingAuth = stubEnv(sessions);
    const refusing = withBucket(workingAuth.env, refusingBucket());
    await expect(purgeDueAccountDeletions(refusing, scheduledFor)).resolves.toEqual({ purged: 0, failed: 1 });
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(1);
    await expect(count('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?', accountId)).resolves.toBe(1);
    await expect(count('SELECT COUNT(*) AS count FROM email_log')).resolves.toBe(2);
    expect(await bucket().head(r2Key)).not.toBeNull();

    // 3. Everything is healthy again: the next sweep purges it and the R2 copies go.
    await expect(purgeDueAccountDeletions(workingAuth.env, scheduledFor)).resolves.toEqual({ purged: 1, failed: 0 });
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(0);
    await expect(count('SELECT COUNT(*) AS count FROM email_log WHERE tenant_id = ?', 'tenant-a')).resolves.toBe(0);
    expect(await bucket().head(r2Key)).toBeNull();
  });

  it('refuses a cancel that arrives mid-sweep with 409 and still purges, so a 200 can never be followed by a purge (#379)', async () => {
    const { accountId, scheduledFor, r2Key } = await seedDueAccount();
    const sessions = new Map<string, StubSession>([[SESSION_PENDING, { accountId, pending: true }]]);
    const { env } = stubEnv(sessions);
    let cancelStatus = 0;
    let cancelBody: unknown = null;
    // The cancel lands while the sweep is revoking: after the snapshot and the claim, before the R2 delete.
    (env.AUTH as unknown as { revokeAccountGrants: (id: number) => Promise<number> }).revokeAccountGrants =
      async () => {
        const response = await worker.fetch(request('/connect/account/deletion', 'DELETE', SESSION_PENDING), env, CTX);
        cancelStatus = response.status;
        cancelBody = await response.json();
        return 1;
      };

    await expect(purgeDueAccountDeletions(env, scheduledFor)).resolves.toEqual({ purged: 1, failed: 0 });
    expect(cancelStatus).toBe(409);
    expect(cancelBody).toHaveProperty('error');
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(0);
    expect(await bucket().head(r2Key)).toBeNull();
  });

  it('does not claim, revoke or delete an account whose request was cancelled (#379)', async () => {
    const { accountId, scheduledFor, r2Key } = await seedDueAccount();
    const { env, calls } = stubEnv(new Map());
    // A cancel after the snapshot is a claim that finds no request: the repository refuses it and the sweep moves on.
    await new AccountDeletionRepository(env.DB).cancel(accountId);
    const repository = new AccountDeletionRepository(env.DB);
    await expect(repository.claimPurge(accountId, scheduledFor)).resolves.toBe(false);
    await expect(purgeDueAccountDeletions(env, scheduledFor)).resolves.toEqual({ purged: 0, failed: 0 });
    expect(calls.revoked).toEqual([]);
    expect(await bucket().head(r2Key)).not.toBeNull();
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(1);
  });

  it('gives the claim back when R2 fails, so the account can still be cancelled and is swept again (#379)', async () => {
    const { accountId, scheduledFor } = await seedDueAccount();
    const sessions = new Map<string, StubSession>([[SESSION_PENDING, { accountId, pending: true }]]);
    const { env } = stubEnv(sessions);
    const refusing = withBucket(env, refusingBucket());
    await expect(purgeDueAccountDeletions(refusing, scheduledFor)).resolves.toEqual({ purged: 0, failed: 1 });
    await expect(
      count('SELECT COUNT(*) AS count FROM accounts WHERE id = ? AND deletion_purge_started_at IS NULL', accountId),
    ).resolves.toBe(1);

    // The failed sweep ended every session; the person signs in again (a pending session) and cancels.
    sessions.set(SESSION_PENDING, { accountId, pending: true });
    const cancel = await worker.fetch(request('/connect/account/deletion', 'DELETE', SESSION_PENDING), env, CTX);
    expect(cancel.status).toBe(200);
    await expect(purgeDueAccountDeletions(env, scheduledFor + 1)).resolves.toEqual({ purged: 0, failed: 0 });
    await expect(count('SELECT COUNT(*) AS count FROM accounts WHERE id = ?', accountId)).resolves.toBe(1);
  });
});
