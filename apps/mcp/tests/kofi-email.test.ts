import { KOFI_EMAIL_CLAIM_LEASE_MS, type KofiDonationInput, KofiDonationRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_EVENT_BYTES } from '../src/donations';
import worker from '../src/index';
import { captureConsole, db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * Issue #310: the claim email's durable state endpoints. The n8n workflow stays stateless: it claims
 * the one send before Gmail is called, settles it as sent or failed after, and a Ko-fi replay can
 * recover an unsent email. The Worker owns the state on `kofi_donations` (migration 0026), keyed by
 * `kofi_transaction_id`, and never stores the donor's address, the redeem code or a token in it.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const TOKEN = 'kofi-code-token-0123456789abcdef';
const TX = 'a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const ADDRESS = 'donor@example.com';

function env(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(TEST_ENV as unknown as Env),
    KOFI_CODE_TOKEN: TOKEN,
    ...overrides,
  } as unknown as Env;
}

function request(
  path: string,
  body: unknown,
  options: { auth?: string | null; method?: string; query?: string; raw?: string } = {},
): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.auth !== null) headers.authorization = options.auth ?? `Bearer ${TOKEN}`;
  const method = options.method ?? 'POST';
  const payload = options.raw ?? (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
  return new Request(new URL(`${path}${options.query ?? ''}`, RESOURCE), {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: payload }),
  });
}

function call(
  path: string,
  body: unknown,
  envOverrides: Record<string, unknown> = {},
  options: { auth?: string | null; method?: string; query?: string; raw?: string } = {},
): Promise<Response> {
  return worker.fetch(request(path, body, options), env(envOverrides), CTX);
}

async function seedKofi(kofiTransactionId: string = TX, overrides: Partial<KofiDonationInput> = {}): Promise<void> {
  await new KofiDonationRepository(db()).recordIfNew({
    kofiTransactionId,
    messageId: `msg-${kofiTransactionId}`,
    type: 'Donation',
    amount: '5.00',
    currency: 'USD',
    email: ADDRESS,
    fromName: 'Jo Donor',
    receivedAt: 1_700_000_000_000,
    outcome: 'pending',
    ...overrides,
  });
}

async function row(kofiTransactionId: string = TX): Promise<Record<string, unknown> | null> {
  return (
    (await db()
      .prepare('SELECT * FROM kofi_donations WHERE kofi_transaction_id = ?')
      .bind(kofiTransactionId)
      .first<Record<string, unknown>>()) ?? null
  );
}

async function count(table: string): Promise<number> {
  return (await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
}

beforeEach(async () => {
  await resetSchema();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the claim email state routes: authentication and shape', () => {
  const routes = ['/kofi/email/claim', '/kofi/email/sent', '/kofi/email/failed'];

  it('answers 405 to any method but POST and writes nothing', async () => {
    await seedKofi();
    for (const path of routes) {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const response = await call(path, { kofi_transaction_id: TX, attempt: 1 }, {}, { method });
        expect(response.status, `${path} ${method}`).toBe(405);
        expect(response.headers.get('allow')).toBe('POST');
      }
    }
    expect((await row())?.email_status).toBe('none');
  });

  it('refuses closed with 503 before reading the body when the token is missing or empty', async () => {
    await seedKofi();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const path of routes) {
      for (const token of [undefined, '']) {
        const response = await call(path, undefined, { KOFI_CODE_TOKEN: token }, { raw: '{nope' });
        expect(response.status, path).toBe(503);
        expect(await response.json()).toEqual({ error: 'not_configured' });
      }
    }
    expect(consoleError).toHaveBeenCalled();
    expect((await row())?.email_status).toBe('none');
  });

  it('answers 401 to a missing, wrong, partial or malformed bearer and never accepts a query token', async () => {
    await seedKofi();
    const captured = captureConsole();
    try {
      for (const path of routes) {
        for (const auth of [null, 'Bearer wrong', `Bearer ${TOKEN.slice(0, -1)}`, `Token ${TOKEN}`, 'Bearer ']) {
          const response = await call(path, { kofi_transaction_id: TX, attempt: 1 }, {}, { auth });
          expect(response.status, `${path} ${String(auth)}`).toBe(401);
          expect(await response.json()).toEqual({ error: 'unauthorized' });
        }
        const query = await call(
          path,
          { kofi_transaction_id: TX, attempt: 1 },
          {},
          { auth: null, query: `?token=${TOKEN}` },
        );
        expect(query.status, path).toBe(401);
      }
    } finally {
      captured.restore();
    }
    for (const line of captured.lines) expect(line).not.toContain(TOKEN);
    expect((await row())?.email_status).toBe('none');
  });

  it('answers 400 for a malformed body, an unreadable transaction id or an oversize body', async () => {
    await seedKofi();
    for (const path of routes) {
      const badBodies: unknown[] = [
        '',
        '{nope',
        '"a string"',
        '[1,2]',
        'null',
        '7',
        {},
        { kofi_transaction_id: undefined },
        { kofi_transaction_id: '' },
        { kofi_transaction_id: '   ' },
        { kofi_transaction_id: 42 },
        { kofi_transaction_id: 'x'.repeat(101) },
      ];
      for (const body of badBodies) {
        const response = await call(path, body);
        expect(response.status, `${path} ${JSON.stringify(body)}`).toBe(400);
        expect(await response.json()).toEqual({ error: 'malformed_body' });
      }
      const oversized = await call(path, undefined, {}, { raw: 'x'.repeat(MAX_EVENT_BYTES + 1) });
      expect(oversized.status, path).toBe(413);
      expect(await oversized.json()).toEqual({ error: 'body_too_large' });
    }
    expect((await row())?.email_status).toBe('none');
  });

  it('requires a positive integer attempt on sent and failed, and ignores one on claim', async () => {
    await seedKofi();
    for (const path of ['/kofi/email/sent', '/kofi/email/failed']) {
      for (const attempt of [undefined, null, 0, -1, 1.5, '1', 1_000_001]) {
        const response = await call(path, { kofi_transaction_id: TX, attempt });
        expect(response.status, `${path} ${String(attempt)}`).toBe(400);
        expect(await response.json()).toEqual({ error: 'malformed_body' });
      }
    }
    const claim = await call('/kofi/email/claim', { kofi_transaction_id: TX, attempt: 'ignored' });
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({
      send: true,
      attempt: 1,
      recipient: ADDRESS,
      amount: '5.00',
    });
  });
});

describe('POST /kofi/email/claim: one sender per payment', () => {
  it('grants the first claim, then refuses a replay after the email was sent', async () => {
    await seedKofi();
    const first = await call('/kofi/email/claim', { kofi_transaction_id: TX });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      send: true,
      attempt: 1,
      recipient: ADDRESS,
      amount: '5.00',
    });

    const sent = await call('/kofi/email/sent', { kofi_transaction_id: TX, attempt: 1 });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ marked: true });

    const replay = await call('/kofi/email/claim', { kofi_transaction_id: TX });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ send: false, state: 'sent' });
    expect(await row()).toMatchObject({
      email_status: 'sent',
      email_attempts: 1,
      email_sent_at: expect.any(Number),
    });
  });

  it('answers in_progress while a live claim is held, and reclaims after the lease expires', async () => {
    await seedKofi();
    expect(await (await call('/kofi/email/claim', { kofi_transaction_id: TX })).json()).toEqual({
      send: true,
      attempt: 1,
      recipient: ADDRESS,
      amount: '5.00',
    });
    expect(await (await call('/kofi/email/claim', { kofi_transaction_id: TX })).json()).toEqual({
      send: false,
      state: 'in_progress',
    });

    await db()
      .prepare('UPDATE kofi_donations SET email_claimed_at = ? WHERE kofi_transaction_id = ?')
      .bind(Date.now() - KOFI_EMAIL_CLAIM_LEASE_MS - 1, TX)
      .run();
    expect(await (await call('/kofi/email/claim', { kofi_transaction_id: TX })).json()).toEqual({
      send: true,
      attempt: 2,
      recipient: ADDRESS,
      amount: '5.00',
    });
  });

  it('lets concurrent claims produce exactly one sender', async () => {
    await seedKofi();
    const answers = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const response = await call('/kofi/email/claim', { kofi_transaction_id: TX });
        return { status: response.status, body: await response.json() };
      }),
    );
    expect(answers.filter((answer) => (answer.body as { send?: boolean }).send === true)).toHaveLength(1);
    expect(answers.filter((answer) => (answer.body as { state?: string }).state === 'in_progress')).toHaveLength(4);
    expect((await row())?.email_attempts).toBe(1);
  });

  it('lets a failed send be claimed again, and a stale attempt cannot settle the newer claim', async () => {
    await seedKofi();
    expect(await (await call('/kofi/email/claim', { kofi_transaction_id: TX })).json()).toEqual({
      send: true,
      attempt: 1,
      recipient: ADDRESS,
      amount: '5.00',
    });
    expect(await (await call('/kofi/email/failed', { kofi_transaction_id: TX, attempt: 1 })).json()).toEqual({
      marked: true,
    });
    expect((await row())?.email_status).toBe('failed');

    expect(await (await call('/kofi/email/claim', { kofi_transaction_id: TX })).json()).toEqual({
      send: true,
      attempt: 2,
      recipient: ADDRESS,
      amount: '5.00',
    });
    expect(await (await call('/kofi/email/sent', { kofi_transaction_id: TX, attempt: 1 })).json()).toEqual({
      marked: false,
    });
    expect(await (await call('/kofi/email/failed', { kofi_transaction_id: TX, attempt: 1 })).json()).toEqual({
      marked: false,
    });
    expect((await row())?.email_status).toBe('sending');
    expect((await row())?.email_attempts).toBe(2);

    expect(await (await call('/kofi/email/sent', { kofi_transaction_id: TX, attempt: 2 })).json()).toEqual({
      marked: true,
    });
    expect(await (await call('/kofi/email/failed', { kofi_transaction_id: TX, attempt: 2 })).json()).toEqual({
      marked: false,
    });
    expect((await row())?.email_status).toBe('sent');
  });

  it('answers not_claimable for an unknown, ignored, no_email or already-claimed payment', async () => {
    await seedKofi('ign', { outcome: 'ignored:type' });
    await seedKofi('nomail', { outcome: 'no_email' });
    await seedKofi('claimed');
    await db()
      .prepare('UPDATE kofi_donations SET claimed_at = 1700000000000 WHERE kofi_transaction_id = ?')
      .bind('claimed')
      .run();

    for (const target of ['unknown', 'ign', 'nomail', 'claimed']) {
      const response = await call('/kofi/email/claim', { kofi_transaction_id: target });
      expect(response.status, target).toBe(200);
      expect(await response.json(), target).toEqual({ send: false, state: 'not_claimable' });
    }
    expect(await count('kofi_donations')).toBe(3);
  });

  it('answers 500 internal when the database fails, without logging the token or address', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      prepare() {
        throw new Error('database unavailable');
      },
    };
    for (const path of ['/kofi/email/claim', '/kofi/email/sent', '/kofi/email/failed']) {
      const response = await call(path, { kofi_transaction_id: TX, attempt: 1 }, { DB: broken });
      expect(response.status, path).toBe(500);
      expect(await response.json()).toEqual({ error: 'internal' });
    }
    expect(consoleError).toHaveBeenCalled();
    for (const [, ...args] of consoleError.mock.calls) {
      const text = args.map(String).join(' ');
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(ADDRESS);
    }
  });

  it('returns the stored recipient and amount on a granted claim, and never logs them or returns them on the other state routes', async () => {
    await seedKofi();
    const captured = captureConsole();
    let claimBody: Record<string, unknown>;
    let otherBodies: string[];
    try {
      const claim = await call('/kofi/email/claim', {
        kofi_transaction_id: TX,
        email: 'attacker@evil.example',
        amount: '500.00',
      });
      claimBody = (await claim.json()) as Record<string, unknown>;
      const sent = await call('/kofi/email/sent', { kofi_transaction_id: TX, attempt: 1 });
      const replay = await call('/kofi/email/claim', { kofi_transaction_id: TX });
      const failed = await call('/kofi/email/failed', { kofi_transaction_id: TX, attempt: 1 });
      otherBodies = [await sent.text(), await replay.text(), await failed.text()];
    } finally {
      captured.restore();
    }
    expect(claimBody).toEqual({ send: true, attempt: 1, recipient: ADDRESS, amount: '5.00' });
    expect(JSON.stringify(claimBody)).not.toContain(TOKEN);
    expect(JSON.stringify(claimBody)).not.toContain('Jo Donor');
    for (const body of otherBodies) {
      expect(body).not.toContain(ADDRESS);
      expect(body).not.toContain('Jo Donor');
    }
    for (const line of captured.lines) {
      expect(line).not.toContain(ADDRESS);
      expect(line).not.toContain(TOKEN);
    }
  });

  it('returns the stored recipient and amount after a replay with changed fields (issue #391)', async () => {
    const WEBHOOK_TOKEN = 'kofi-webhook-token-0123456789abcdef';
    const webhookEnv = env({ KOFI_WEBHOOK_TOKEN: WEBHOOK_TOKEN });
    const deliver = (fields: Record<string, unknown> = {}) => {
      const payload = {
        verification_token: WEBHOOK_TOKEN,
        message_id: 'msg-stored',
        type: 'Donation',
        amount: '5.00',
        currency: 'USD',
        email: ADDRESS,
        from_name: 'Jo Donor',
        kofi_transaction_id: TX,
        ...fields,
      };
      return worker.fetch(
        new Request(new URL('/kofi/webhook', RESOURCE), {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ data: JSON.stringify(payload) }).toString(),
        }),
        webhookEnv,
        CTX,
      );
    };

    const first = await deliver();
    expect(first.status).toBe(200);
    const firstText = await first.text();
    expect(JSON.parse(firstText)).toEqual({ received: true, outcome: 'pending', created: true });
    expect(firstText).not.toContain(ADDRESS);

    const replay = await deliver({
      message_id: 'msg-replay',
      type: 'Commission',
      amount: '500.00',
      email: 'attacker@evil.example',
    });
    expect(replay.status).toBe(200);
    const replayText = await replay.text();
    expect(JSON.parse(replayText)).toEqual({ received: true, outcome: 'pending', created: false });
    expect(replayText).not.toContain('attacker@evil.example');
    expect(replayText).not.toContain(ADDRESS);

    const claim = await call('/kofi/email/claim', {
      kofi_transaction_id: TX,
      email: 'attacker@evil.example',
      amount: '500.00',
    });
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({
      send: true,
      attempt: 1,
      recipient: ADDRESS,
      amount: '5.00',
    });
  });

  it('fails closed with 500 when the stored pending row has no address or amount (issue #391)', async () => {
    await seedKofi('no-address', { email: null, amount: '5.00', outcome: 'pending' });
    await seedKofi('no-amount', { email: ADDRESS, amount: null, outcome: 'pending' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    for (const target of ['no-address', 'no-amount']) {
      const response = await call('/kofi/email/claim', {
        kofi_transaction_id: target,
        email: 'attacker@evil.example',
        amount: '500.00',
      });
      expect(response.status, target).toBe(500);
      const text = await response.text();
      expect(JSON.parse(text), target).toEqual({ error: 'internal' });
      expect(text, target).not.toContain('attacker@evil.example');
      if (target === 'no-amount') expect(text, target).not.toContain(ADDRESS);
      const stored = await row(target);
      expect(stored?.email_status, target).toBe('none');
      expect(stored?.email_attempts, target).toBe(0);
    }
    expect(consoleError).toHaveBeenCalled();
    for (const [, ...args] of consoleError.mock.calls) {
      const line = args.map(String).join(' ');
      expect(line).not.toContain(ADDRESS);
      expect(line).not.toContain('attacker@evil.example');
    }
  });
});
