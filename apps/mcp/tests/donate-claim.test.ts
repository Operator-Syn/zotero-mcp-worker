import {
  AuditRepository,
  BOOST_DURATION_DAYS,
  KofiDonationRepository,
  type TenantStatus,
  TenantsRepository,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import worker from '../src/index';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issue #288: `POST /connect/donate/claim`. A signed-in account claims the Ko-fi payments recorded for
 * its own email (or a typed fallback address); each claim is one batch with its boost and audit row, a
 * payment is claimed once however many requests race for it, and the answer is no oracle.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const SESSION = 'live-session-id-0000000000000000';
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const DAY_MS = 24 * 60 * 60 * 1000;
const BOOST_MS = BOOST_DURATION_DAYS * DAY_MS;
const BAD_BODY = 'Send a JSON object with an "email" field.';

function envFor(session: { accountId: number } | null): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    AUTH: { validateConnectSession: async () => session },
  } as unknown as Env;
}

function claimRequest(body: unknown, options: { cookie?: boolean; method?: string } = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.cookie !== false) headers.cookie = `connect_session=${SESSION}`;
  const method = options.method ?? 'POST';
  return new Request(new URL('/connect/donate/claim', RESOURCE), {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function claim(body: unknown, accountId: number | null): Promise<Response> {
  return worker.fetch(claimRequest(body), envFor(accountId === null ? null : { accountId }), CTX);
}

/** A signed-in person with a tenant already and, optionally, the Google-verified address on the account. */
async function person(
  name: string,
  options: { email?: string; status?: TenantStatus } = {},
): Promise<{ accountId: number; tenantId: string }> {
  const repo = new TenantsRepository(db());
  const account = await repo.createAccount({ authIssuer: 'https://accounts.google.com', authSubject: name });
  if (options.email !== undefined) {
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind(options.email, account.id).run();
  }
  await repo.createTenant({ id: `acct_${account.id}`, accountId: account.id, status: options.status });
  return { accountId: account.id, tenantId: `acct_${account.id}` };
}

async function kofiRow(
  id: string,
  options: { email?: string | null; amount?: string; outcome?: 'pending' | 'no_email' | `ignored:${string}` } = {},
): Promise<void> {
  await new KofiDonationRepository(db()).recordIfNew({
    kofiTransactionId: id,
    messageId: `msg-${id}`,
    type: 'Donation',
    amount: options.amount ?? '5.00',
    currency: 'USD',
    email: options.email === undefined ? 'donor@example.com' : options.email,
    fromName: 'Jo Donor',
    receivedAt: 1_700_000_000_000,
    outcome: options.outcome ?? 'pending',
  });
}

async function kofiRowOf(id: string) {
  return new KofiDonationRepository(db()).byTransaction(id);
}

async function boostOf(tenantId: string): Promise<number | null> {
  return (await new TenantsRepository(db()).getTenant(tenantId))?.boostUntil ?? null;
}

async function donationAudit(tenantId: string) {
  return (await new AuditRepository(db()).listForTenant(tenantId)).filter((row) => row.action === 'donation_received');
}

async function count(table: string): Promise<number> {
  return (await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
}

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

beforeEach(async () => {
  await resetSchema();
  await db().prepare('DROP TABLE IF EXISTS email_log').run();
  await db().batch(statements(migration0021).map((sql) => db().prepare(sql)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /connect/donate/claim', () => {
  it('answers 401 without a session and reads nothing', async () => {
    await kofiRow('tx-1', { email: 'donor@example.com' });
    const unsigned = await worker.fetch(claimRequest({}, { cookie: false }), envFor(null), CTX);
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: 'Sign in to continue.' });
    expect((await kofiRowOf('tx-1'))?.claimedAt).toBeNull();
  });

  it('is POST only', async () => {
    const response = await worker.fetch(claimRequest({}, { method: 'GET' }), envFor({ accountId: 1 }), CTX);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('auto-claims by the account email case-insensitively: boost, audit, claimed columns, no mail', async () => {
    const { accountId, tenantId } = await person('a', { email: 'Donor@Example.COM' });
    await kofiRow('tx-1', { email: 'donor@example.com', amount: '12.50' });

    const before = Date.now();
    const response = await claim({}, accountId);
    const after = Date.now();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { claimed: string[]; boostUntil: number };
    expect(Object.keys(body).sort()).toEqual(['boostUntil', 'claimed']);
    expect(body.claimed).toEqual(['12.50']);
    expect(body.boostUntil).toBeGreaterThanOrEqual(before + BOOST_MS);
    expect(body.boostUntil).toBeLessThanOrEqual(after + BOOST_MS);
    expect(await boostOf(tenantId)).toBe(body.boostUntil);

    const claimedAt = body.boostUntil - BOOST_MS;
    expect(await kofiRowOf('tx-1')).toMatchObject({
      outcome: 'pending',
      claimedAt,
      claimedTenantId: tenantId,
    });
    expect(await donationAudit(tenantId)).toEqual([
      {
        tenantId,
        actorKind: 'account',
        actorId: String(accountId),
        action: 'donation_received',
        field: 'donation',
        eventId: null,
        amount: '12.50',
        at: claimedAt,
      },
    ]);
    expect(await count('email_log')).toBe(0);
    expect(await count('donation_codes')).toBe(0);
  });

  it('a second auto-claim answers claimed: [] with the same boost and writes nothing', async () => {
    const { accountId, tenantId } = await person('a', { email: 'donor@example.com' });
    await kofiRow('tx-1');

    const first = (await (await claim({}, accountId)).json()) as { claimed: string[]; boostUntil: number };
    expect(first.claimed).toEqual(['5.00']);

    for (let repeat = 0; repeat < 2; repeat += 1) {
      const again = await claim({}, accountId);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ claimed: [], boostUntil: first.boostUntil });
    }
    expect(await boostOf(tenantId)).toBe(first.boostUntil);
    expect(await donationAudit(tenantId)).toHaveLength(1);
    expect(await count('email_log')).toBe(0);
  });

  it('claims a row by a typed fallback email, trimmed and case-insensitively', async () => {
    const { accountId, tenantId } = await person('a', { email: 'mine@example.com' });
    await kofiRow('tx-1', { email: 'other@example.com', amount: '7.00' });

    const response = await claim({ email: '  OTHER@Example.COM  ' }, accountId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { claimed: string[]; boostUntil: number };
    expect(body.claimed).toEqual(['7.00']);
    expect(await boostOf(tenantId)).toBe(body.boostUntil);
    expect(await kofiRowOf('tx-1')).toMatchObject({ claimedTenantId: tenantId, claimedAt: body.boostUntil - BOOST_MS });
    expect(await donationAudit(tenantId)).toHaveLength(1);
  });

  it('answers a typed email matching nothing with claimed: [] and writes nothing', async () => {
    const { accountId, tenantId } = await person('a', { email: 'mine@example.com' });
    await kofiRow('tx-1', { email: 'someone@example.com' });

    const response = await claim({ email: 'nobody@example.com' }, accountId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ claimed: [], boostUntil: null });
    expect(await boostOf(tenantId)).toBeNull();
    expect(await donationAudit(tenantId)).toEqual([]);
    expect((await kofiRowOf('tx-1'))?.claimedAt).toBeNull();
  });

  it('never lets another account claim an already-claimed row, and ignores a tenant in the body', async () => {
    const a = await person('a', { email: 'donor@example.com' });
    const b = await person('b', { email: 'other@example.com' });
    await kofiRow('tx-1', { email: 'donor@example.com' });

    expect((await claim({}, a.accountId)).status).toBe(200);
    const stolen = await worker.fetch(
      claimRequest({ email: 'donor@example.com', tenant: b.tenantId, tenantId: b.tenantId, accountId: b.accountId }),
      envFor({ accountId: b.accountId }),
      CTX,
    );
    expect(stolen.status).toBe(200);
    expect(await stolen.json()).toEqual({ claimed: [], boostUntil: null });
    expect(await boostOf(b.tenantId)).toBeNull();
    expect(await donationAudit(b.tenantId)).toEqual([]);
    expect((await kofiRowOf('tx-1'))?.claimedTenantId).toBe(a.tenantId);
    expect(await count('email_log')).toBe(0);
  });

  it('two concurrent claims for one row grant exactly one thirty-day boost and one audit row', async () => {
    const { accountId, tenantId } = await person('a', { email: 'donor@example.com' });
    await kofiRow('tx-1');

    const before = Date.now();
    const answers = await Promise.all([claim({}, accountId), claim({}, accountId)]);
    const bodies = (await Promise.all(answers.map((answer) => answer.json()))) as {
      claimed: string[];
      boostUntil: number | null;
    }[];
    expect(answers.every((answer) => answer.status === 200)).toBe(true);
    expect(bodies.flatMap((body) => body.claimed)).toEqual(['5.00']);
    const until = await boostOf(tenantId);
    expect(until).not.toBeNull();
    expect(until as number).toBeGreaterThanOrEqual(before + BOOST_MS);
    expect(until as number).toBeLessThanOrEqual(Date.now() + BOOST_MS);
    expect(await donationAudit(tenantId)).toHaveLength(1);
  });

  it('refuses a malformed body, a non-object body and an unusable email with one 400 sentence', async () => {
    const { accountId, tenantId } = await person('a', { email: 'donor@example.com' });
    const badBodies: unknown[] = [
      '{nope',
      '"a string"',
      '[1,2]',
      'null',
      '7',
      { email: 42 },
      { email: null },
      { email: '' },
      { email: '   ' },
      { email: 'not-an-email' },
      { email: ' a@b.com<script>' },
    ];
    for (const body of badBodies) {
      const response = await claim(body, accountId);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json(), JSON.stringify(body)).toEqual({ error: BAD_BODY });
    }
    expect(await boostOf(tenantId)).toBeNull();
    expect(await donationAudit(tenantId)).toEqual([]);
  });

  it('allows a suspended tenant to claim its own payment', async () => {
    const { accountId, tenantId } = await person('a', { email: 'donor@example.com', status: 'suspended' });
    await kofiRow('tx-1', { amount: '7.00' });

    const response = await claim({}, accountId);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { claimed: string[] }).claimed).toEqual(['7.00']);
    expect(await boostOf(tenantId)).not.toBeNull();
    expect(await donationAudit(tenantId)).toHaveLength(1);
  });

  it('never claims ignored or no_email rows even when their email matches', async () => {
    const { accountId, tenantId } = await person('a', { email: 'donor@example.com' });
    await kofiRow('tx-ignored', { email: 'donor@example.com', outcome: 'ignored:type' });
    await kofiRow('tx-nomail', { email: 'donor@example.com', outcome: 'no_email' });

    const response = await claim({}, accountId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ claimed: [], boostUntil: null });
    expect((await kofiRowOf('tx-ignored'))?.claimedAt).toBeNull();
    expect((await kofiRowOf('tx-nomail'))?.claimedAt).toBeNull();
    expect(await boostOf(tenantId)).toBeNull();
    expect(await donationAudit(tenantId)).toEqual([]);
  });

  it('binds only the pending row matching the account, leaving another email’s row unclaimed', async () => {
    const mine = await person('a', { email: 'a@example.com' });
    await person('b', { email: 'b@example.com' });
    await kofiRow('tx-mine', { email: 'A@Example.com', amount: '5.00' });
    await kofiRow('tx-theirs', { email: 'b@example.com', amount: '9.00' });

    const response = await claim({}, mine.accountId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { claimed: string[]; boostUntil: number };
    expect(body.claimed).toEqual(['5.00']);
    expect(await kofiRowOf('tx-mine')).toMatchObject({ claimedTenantId: mine.tenantId });
    expect((await kofiRowOf('tx-theirs'))?.claimedAt).toBeNull();
    expect(await count('email_log')).toBe(0);
  });
});
