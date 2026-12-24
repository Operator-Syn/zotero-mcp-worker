import {
  AuditRepository,
  BOOST_DURATION_DAYS,
  DonationCodeRepository,
  deriveKofiDonationCode,
  generateDonationCode,
  KofiDonationRepository,
  TenantsRepository,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { captureConsole, db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issue #154: `POST /connect/donate/redeem`. A code is spent by a signed-in account for its own tenant;
 * the amount comes from the code's row, the grant is one batch with its audit row, and every refusal is
 * one sentence that says nothing about which codes exist.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const SESSION = 'live-session-id-0000000000000000';
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const DAY_MS = 24 * 60 * 60 * 1000;
const BOOST_MS = BOOST_DURATION_DAYS * DAY_MS;
const REFUSAL = 'That code is not valid, has already been used or was typed wrong.';
const AMOUNT = '25.00';

function envFor(session: { accountId: number } | null): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    AUTH: { validateConnectSession: async () => session },
  } as unknown as Env;
}

function redeemRequest(body: unknown, options: { cookie?: boolean; method?: string } = {}): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.cookie !== false) headers.cookie = `connect_session=${SESSION}`;
  const method = options.method ?? 'POST';
  return new Request(new URL('/connect/donate/redeem', RESOURCE), {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function redeem(code: unknown, accountId: number | null): Promise<Response> {
  return worker.fetch(redeemRequest({ code }), envFor(accountId === null ? null : { accountId }), CTX);
}

function claimRequest(body: unknown): Request {
  return new Request(new URL('/connect/donate/claim', RESOURCE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `connect_session=${SESSION}` },
    body: JSON.stringify(body),
  });
}

function claim(body: unknown, accountId: number): Promise<Response> {
  return worker.fetch(claimRequest(body), envFor({ accountId }), CTX);
}

/** A signed-in person with a tenant already, so a test controls its boost. */
async function person(name: string, email?: string): Promise<{ accountId: number; tenantId: string }> {
  const repo = new TenantsRepository(db());
  const account = await repo.createAccount({ authIssuer: 'https://accounts.google.com', authSubject: name });
  if (email !== undefined) {
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind(email, account.id).run();
  }
  await repo.createTenant({ id: `acct_${account.id}`, accountId: account.id });
  return { accountId: account.id, tenantId: `acct_${account.id}` };
}

async function issued(amount = AMOUNT): Promise<{ code: string; hash: string }> {
  const generated = await generateDonationCode();
  await new DonationCodeRepository(db()).issue(generated.hash, amount, Date.now());
  return generated;
}

const KOFI_KEY = 'redeem-linked-key-0123456789abcdef';

async function linkedIssued(kofiTransactionId: string, amount = AMOUNT): Promise<{ code: string; hash: string }> {
  await new KofiDonationRepository(db()).recordIfNew({
    kofiTransactionId,
    messageId: `msg-${kofiTransactionId}`,
    type: 'Donation',
    amount,
    currency: 'USD',
    email: 'donor@example.com',
    fromName: 'Jo Donor',
    receivedAt: 1_700_000_000_000,
    outcome: 'pending',
  });
  const derived = await deriveKofiDonationCode(KOFI_KEY, kofiTransactionId);
  await new DonationCodeRepository(db()).issueKofi(derived.hash, kofiTransactionId, Date.now());
  return derived;
}

async function boostOf(tenantId: string): Promise<number | null> {
  return (await new TenantsRepository(db()).getTenant(tenantId))?.boostUntil ?? null;
}

async function donationAudit(tenantId: string) {
  return (await new AuditRepository(db()).listForTenant(tenantId)).filter((row) => row.action === 'donation_received');
}

beforeEach(async () => {
  await resetSchema();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /connect/donate/redeem', () => {
  it('answers 401 without a session and reads nothing', async () => {
    const { code, hash } = await issued();
    const unsigned = await worker.fetch(redeemRequest({ code }, { cookie: false }), envFor(null), CTX);
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: 'Sign in to continue.' });

    const stale = await redeem(code, null);
    expect(stale.status).toBe(401);
    expect((await new DonationCodeRepository(db()).byHash(hash))?.redeemedAt).toBeNull();
  });

  it('is POST only', async () => {
    const response = await worker.fetch(redeemRequest({}, { method: 'GET' }), envFor({ accountId: 1 }), CTX);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('answers a malformed, an unknown and a spent code with the same 422 sentence', async () => {
    const { accountId } = await person('a');
    const spent = await issued();
    expect((await redeem(spent.code, accountId)).status).toBe(200);

    const unknown = await generateDonationCode();
    const answers = await Promise.all(
      ['not-a-code', '', 12, null, `${'0'.repeat(25)}U`, unknown.code, spent.code].map(async (code) => {
        const response = await redeem(code, accountId);
        return { status: response.status, body: await response.json() };
      }),
    );
    for (const answer of answers) expect(answer).toEqual({ status: 422, body: { error: REFUSAL } });
  });

  it('refuses a body that is not JSON, and one with no code, as a refusal that leaks nothing', async () => {
    const { accountId } = await person('a');
    const broken = await worker.fetch(redeemRequest('{nope'), envFor({ accountId }), CTX);
    expect(broken.status).toBe(400);
    const missing = await redeem(undefined, accountId);
    expect(missing.status).toBe(422);
    expect(await missing.json()).toEqual({ error: REFUSAL });
  });

  it('spends a code: 200 with the amount and the boost end, a spent row and one audit row', async () => {
    const { accountId, tenantId } = await person('a');
    const { code, hash } = await issued('12.50');

    const before = Date.now();
    const response = await redeem(code, accountId);
    const after = Date.now();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { amount: string; boostUntil: number };
    expect(Object.keys(body).sort()).toEqual(['amount', 'boostUntil']);
    expect(body.amount).toBe('12.50');
    expect(body.boostUntil).toBeGreaterThanOrEqual(before + BOOST_MS);
    expect(body.boostUntil).toBeLessThanOrEqual(after + BOOST_MS);
    expect(await boostOf(tenantId)).toBe(body.boostUntil);

    const row = await new DonationCodeRepository(db()).byHash(hash);
    expect(row?.redeemedTenantId).toBe(tenantId);
    expect(row?.redeemedAt).toBe(body.boostUntil - BOOST_MS);

    expect(await donationAudit(tenantId)).toEqual([
      {
        tenantId,
        actorKind: 'account',
        actorId: String(accountId),
        action: 'donation_received',
        field: 'donation',
        eventId: null,
        amount: '12.50',
        at: body.boostUntil - BOOST_MS,
      },
    ]);
  });

  it('accepts the code however it is typed', async () => {
    const { accountId } = await person('a');
    const { code } = await issued();
    const typed = ` ${code.toLowerCase().replaceAll('-', ' ')} `;
    expect((await redeem(typed, accountId)).status).toBe(200);
  });

  it('stacks on a boost that is still running: MAX(existing, now) + the duration', async () => {
    const { accountId, tenantId } = await person('a');
    const live = Date.now() + 10 * DAY_MS;
    await db().prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(live, tenantId).run();
    const { code } = await issued();

    const response = await redeem(code, accountId);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { boostUntil: number }).boostUntil).toBe(live + BOOST_MS);
    expect(await boostOf(tenantId)).toBe(live + BOOST_MS);
  });

  it('starts from now when the old boost has lapsed', async () => {
    const { accountId, tenantId } = await person('a');
    await db().prepare('UPDATE tenants SET boost_until = ? WHERE id = ?').bind(1_000, tenantId).run();
    const { code } = await issued();
    const before = Date.now();
    expect((await redeem(code, accountId)).status).toBe(200);
    expect(await boostOf(tenantId)).toBeGreaterThanOrEqual(before + BOOST_MS);
  });

  it('gives a signed-in person with no tenant one, then spends the code on it', async () => {
    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: 'fresh',
    });
    const { code } = await issued();
    const response = await redeem(code, created.id);
    expect(response.status).toBe(200);
    expect(await boostOf(`acct_${created.id}`)).not.toBeNull();
  });

  it('spends a code once: the same code twice is one boost, one audit row and a 422', async () => {
    const { accountId, tenantId } = await person('a');
    const { code } = await issued();

    expect((await redeem(code, accountId)).status).toBe(200);
    const boosted = await boostOf(tenantId);
    const second = await redeem(code, accountId);
    expect(second.status).toBe(422);
    expect(await second.json()).toEqual({ error: REFUSAL });
    expect(await boostOf(tenantId)).toBe(boosted);
    expect(await donationAudit(tenantId)).toHaveLength(1);
  });

  it('a spent or unknown code writes no boost and no audit row at all', async () => {
    const { accountId, tenantId } = await person('a');
    const unknown = await generateDonationCode();
    expect((await redeem(unknown.code, accountId)).status).toBe(422);
    expect(await boostOf(tenantId)).toBeNull();
    expect(await new AuditRepository(db()).listForTenant(tenantId)).toEqual([]);
  });

  it('two concurrent redeems of one code: exactly one 200, one 422, one extension, one audit row', async () => {
    const { accountId, tenantId } = await person('a');
    const { code } = await issued();

    const answers = await Promise.all([redeem(code, accountId), redeem(code, accountId)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 422]);
    const winner = answers.find((answer) => answer.status === 200) as Response;
    const boostUntil = ((await winner.json()) as { boostUntil: number }).boostUntil;
    expect(await boostOf(tenantId)).toBe(boostUntil);
    expect(await donationAudit(tenantId)).toHaveLength(1);
  });

  it('two accounts racing one code: one of them wins and only the winner is boosted', async () => {
    const a = await person('a');
    const b = await person('b');
    const { code, hash } = await issued();

    const answers = await Promise.all([redeem(code, a.accountId), redeem(code, b.accountId)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 422]);
    const winner = answers[0]?.status === 200 ? a : b;
    const loser = winner === a ? b : a;
    expect(await boostOf(winner.tenantId)).not.toBeNull();
    expect(await boostOf(loser.tenantId)).toBeNull();
    expect((await new DonationCodeRepository(db()).byHash(hash))?.redeemedTenantId).toBe(winner.tenantId);
    expect(await donationAudit(loser.tenantId)).toEqual([]);
  });

  it("a code redeemed by tenant A never boosts tenant B, and a body naming B's tenant is ignored", async () => {
    const a = await person('a');
    const b = await person('b');
    const { code } = await issued();

    const response = await worker.fetch(
      redeemRequest({ code, tenant: b.tenantId, tenantId: b.tenantId, accountId: b.accountId, amount: '500.00' }),
      envFor({ accountId: a.accountId }),
      CTX,
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { amount: string }).amount).toBe(AMOUNT);
    expect(await boostOf(a.tenantId)).not.toBeNull();
    expect(await boostOf(b.tenantId)).toBeNull();
    expect(await donationAudit(b.tenantId)).toEqual([]);
  });

  it('keeps the plaintext out of every stored column, the audit and the console', async () => {
    const { accountId } = await person('a');
    const { code, hash } = await issued();
    const canonical = code.replaceAll('-', '');
    const captured = captureConsole();
    try {
      expect((await redeem(code, accountId)).status).toBe(200);
      const refused = await redeem(code, accountId);
      expect(refused.status).toBe(422);
      expect(JSON.stringify(await refused.json())).not.toContain(canonical);
    } finally {
      captured.restore();
    }

    const stored = JSON.stringify(
      (
        await Promise.all(
          ['donation_codes', 'audit_events', 'tenants', 'accounts', 'usage_rate', 'usage_daily', 'donation_events'].map(
            async (table) => (await db().prepare(`SELECT * FROM ${table}`).all()).results,
          ),
        )
      ).flat(),
    );
    expect(stored).not.toContain(canonical);
    expect(stored).not.toContain(code);
    expect(stored).toContain(hash);
    for (const line of captured.lines) {
      expect(line).not.toContain(canonical);
      expect(line).not.toContain(code);
    }
  });

  it('redeems a linked Ko-fi code then an email claim by the same account claims nothing', async () => {
    const { accountId, tenantId } = await person('a', 'donor@example.com');
    const tx = 'tx-linked-a';
    const { code, hash } = await linkedIssued(tx, '9.00');

    const before = Date.now();
    const response = await redeem(code, accountId);
    const after = Date.now();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { amount: string; boostUntil: number };
    expect(body.amount).toBe('9.00');
    expect(body.boostUntil).toBeGreaterThanOrEqual(before + BOOST_MS);
    expect(body.boostUntil).toBeLessThanOrEqual(after + BOOST_MS);

    const claimedAt = body.boostUntil - BOOST_MS;
    expect(await new DonationCodeRepository(db()).byHash(hash)).toEqual({
      amount: '9.00',
      redeemedAt: claimedAt,
      redeemedTenantId: tenantId,
    });
    expect(await new KofiDonationRepository(db()).byTransaction(tx)).toMatchObject({
      claimedAt,
      claimedTenantId: tenantId,
    });

    const claimResponse = await claim({}, accountId);
    expect(claimResponse.status).toBe(200);
    expect(await claimResponse.json()).toEqual({ claimed: [], boostUntil: body.boostUntil });
    expect(await boostOf(tenantId)).toBe(body.boostUntil);
    expect(await donationAudit(tenantId)).toHaveLength(1);
  });

  it('refuses a linked code after an email claim won first: 422 and nothing written', async () => {
    const { accountId, tenantId } = await person('a', 'donor@example.com');
    const tx = 'tx-linked-b';
    const { code, hash } = await linkedIssued(tx, '9.00');

    const claimResponse = await claim({}, accountId);
    expect(claimResponse.status).toBe(200);
    const claimBody = (await claimResponse.json()) as { claimed: string[]; boostUntil: number };
    expect(claimBody.claimed).toEqual(['9.00']);
    const boosted = await boostOf(tenantId);
    expect(boosted).toBe(claimBody.boostUntil);
    const claimedAt = claimBody.boostUntil - BOOST_MS;

    const redeemResponse = await redeem(code, accountId);
    expect(redeemResponse.status).toBe(422);
    expect(await redeemResponse.json()).toEqual({ error: REFUSAL });
    expect(await boostOf(tenantId)).toBe(boosted);
    expect(await donationAudit(tenantId)).toHaveLength(1);
    expect(await new DonationCodeRepository(db()).byHash(hash)).toEqual({
      amount: '9.00',
      redeemedAt: null,
      redeemedTenantId: null,
    });
    expect(await new KofiDonationRepository(db()).byTransaction(tx)).toMatchObject({
      claimedAt,
      claimedTenantId: tenantId,
    });
  });

  it('redeems a linked code once under two concurrent requests: one 200, one 422, one grant', async () => {
    const { accountId, tenantId } = await person('a', 'donor@example.com');
    const tx = 'tx-linked-c';
    const { code, hash } = await linkedIssued(tx, '9.00');

    const before = Date.now();
    const answers = await Promise.all([redeem(code, accountId), redeem(code, accountId)]);
    const after = Date.now();
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 422]);
    const winner = answers.find((answer) => answer.status === 200) as Response;
    const body = (await winner.json()) as { amount: string; boostUntil: number };
    expect(body.amount).toBe('9.00');
    expect(body.boostUntil).toBeGreaterThanOrEqual(before + BOOST_MS);
    expect(body.boostUntil).toBeLessThanOrEqual(after + BOOST_MS);

    const claimedAt = body.boostUntil - BOOST_MS;
    expect(await boostOf(tenantId)).toBe(body.boostUntil);
    expect(await donationAudit(tenantId)).toHaveLength(1);
    expect(await new DonationCodeRepository(db()).byHash(hash)).toEqual({
      amount: '9.00',
      redeemedAt: claimedAt,
      redeemedTenantId: tenantId,
    });
    expect(await new KofiDonationRepository(db()).byTransaction(tx)).toMatchObject({
      claimedAt,
      claimedTenantId: tenantId,
    });
  });

  it('lets a racing linked redeem and email claim grant exactly one of them', async () => {
    const { accountId, tenantId } = await person('a', 'donor@example.com');
    const tx = 'tx-linked-d';
    const { code, hash } = await linkedIssued(tx, '9.00');

    const before = Date.now();
    const [redeemResponse, claimResponse] = await Promise.all([redeem(code, accountId), claim({}, accountId)]);
    const after = Date.now();
    const redeemBody = (await redeemResponse.json()) as { amount?: string; error?: string; boostUntil?: number };
    const claimBody = (await claimResponse.json()) as { claimed: string[]; boostUntil: number };

    expect(claimResponse.status).toBe(200);
    const redeemWon = redeemResponse.status === 200;
    if (redeemWon) {
      expect(redeemBody.amount).toBe('9.00');
      expect(claimBody.claimed).toEqual([]);
      expect(claimBody.boostUntil).toBe(redeemBody.boostUntil);
    } else {
      expect(redeemResponse.status).toBe(422);
      expect(redeemBody).toEqual({ error: REFUSAL });
      expect(claimBody.claimed).toEqual(['9.00']);
    }

    const boostUntil = redeemWon ? (redeemBody.boostUntil as number) : claimBody.boostUntil;
    expect(await boostOf(tenantId)).toBe(boostUntil);
    expect(boostUntil).toBeGreaterThanOrEqual(before + BOOST_MS);
    expect(boostUntil).toBeLessThanOrEqual(after + BOOST_MS);
    expect(await donationAudit(tenantId)).toHaveLength(1);

    const claimedAt = boostUntil - BOOST_MS;
    expect(await new KofiDonationRepository(db()).byTransaction(tx)).toMatchObject({
      claimedAt,
      claimedTenantId: tenantId,
    });
    expect(await new DonationCodeRepository(db()).byHash(hash)).toEqual({
      amount: '9.00',
      redeemedAt: redeemWon ? claimedAt : null,
      redeemedTenantId: redeemWon ? tenantId : null,
    });
  });

  it('keeps an operator-issued code unlinked and leaves Ko-fi rows untouched', async () => {
    const { accountId } = await person('a');
    const { code, hash } = await issued('12.50');

    expect((await redeem(code, accountId)).status).toBe(200);
    const row = await db()
      .prepare('SELECT kofi_transaction_id FROM donation_codes WHERE code_hash = ?')
      .bind(hash)
      .first<{ kofi_transaction_id: string | null }>();
    expect(row?.kofi_transaction_id).toBeNull();
    expect((await db().prepare('SELECT COUNT(*) AS n FROM kofi_donations').first<{ n: number }>())?.n).toBe(0);
  });
});
