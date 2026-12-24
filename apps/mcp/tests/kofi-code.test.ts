import { deriveKofiDonationCode, type KofiDonationInput, KofiDonationRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_EVENT_BYTES } from '../src/donations';
import worker from '../src/index';
import { captureConsole, db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * `POST /kofi/code`: the token-authenticated internal endpoint the n8n workflow calls to fetch the
 * redeemable code derived for a pending Ko-fi payment. The code is deterministic per transaction from
 * `KOFI_CODE_KEY`, only its SHA-256 is stored, and no plaintext is returned to the webhook, stored in D1 or
 * logged.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const TOKEN = 'kofi-code-token-0123456789abcdef';
const KEY = 'kofi-code-key-0123456789abcdef';
const TX = 'd4f0a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
const ADDRESS = 'donor@example.com';
const OK_CODE = /^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{2}$/;

function env(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(TEST_ENV as unknown as Env),
    KOFI_CODE_TOKEN: TOKEN,
    KOFI_CODE_KEY: KEY,
    ...overrides,
  } as unknown as Env;
}

function request(
  body: unknown,
  options: { auth?: string | null; method?: string; query?: string; raw?: string } = {},
): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.auth !== null) headers.authorization = options.auth ?? `Bearer ${TOKEN}`;
  const method = options.method ?? 'POST';
  const payload = options.raw ?? (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
  return new Request(new URL(`/kofi/code${options.query ?? ''}`, RESOURCE), {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: payload }),
  });
}

function fetchCode(
  body: unknown,
  envOverrides: Record<string, unknown> = {},
  options: { auth?: string | null; method?: string; query?: string; raw?: string } = {},
): Promise<Response> {
  return workerFetch(request(body, options), env(envOverrides));
}

function workerFetch(req: Request, environment: Env): Promise<Response> {
  return worker.fetch(req, environment, CTX);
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

async function count(table: string): Promise<number> {
  return (await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
}

async function codeRows(): Promise<Record<string, unknown>[]> {
  return (await db().prepare('SELECT * FROM donation_codes ORDER BY id').all<Record<string, unknown>>()).results;
}

beforeEach(async () => {
  await resetSchema();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /kofi/code: authentication and shape', () => {
  it('answers 405 to any method but POST and writes nothing', async () => {
    await seedKofi();
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const response = await fetchCode({ kofi_transaction_id: TX }, {}, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
    expect(await count('donation_codes')).toBe(0);
  });

  it('refuses closed with 503 before reading the body when either secret is missing or empty', async () => {
    await seedKofi();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const overrides of [
      { KOFI_CODE_TOKEN: undefined },
      { KOFI_CODE_TOKEN: '' },
      { KOFI_CODE_KEY: undefined },
      { KOFI_CODE_KEY: '' },
    ]) {
      for (const raw of ['{nope', '']) {
        const response = await fetchCode(undefined, overrides, {
          auth: `Bearer ${TOKEN}`,
          raw,
        });
        expect(await response.json()).toEqual({ error: 'not_configured' });
        expect(response.status).toBe(503);
      }
    }
    expect(await count('donation_codes')).toBe(0);
    expect(consoleError).toHaveBeenCalled();
  });

  it('answers 401 to a missing, wrong, partial or malformed bearer and never accepts a query token', async () => {
    await seedKofi();
    const captured = captureConsole();
    try {
      const authHeaders = [
        null,
        'Bearer wrong',
        `Bearer ${TOKEN.slice(0, -1)}`,
        `Bearer ${TOKEN}x`,
        `Bearer ${TOKEN.toUpperCase()}`,
        `Token ${TOKEN}`,
        'Bearer ',
        `Bearer ${TOKEN} extra`,
        'Bearer',
      ];
      for (const auth of authHeaders) {
        const response = await fetchCode({ kofi_transaction_id: TX }, {}, { auth });
        expect(response.status, String(auth)).toBe(401);
        expect(await response.json()).toEqual({ error: 'unauthorized' });
      }
      // A token in the query string is never read: only the Authorization header authenticates.
      const query = await fetchCode({ kofi_transaction_id: TX }, {}, { auth: null, query: `?token=${TOKEN}` });
      expect(query.status).toBe(401);
      expect(await query.json()).toEqual({ error: 'unauthorized' });
    } finally {
      captured.restore();
    }
    for (const line of captured.lines) expect(line).not.toContain(TOKEN);
    expect(await count('donation_codes')).toBe(0);
  });

  it('answers 400 for a malformed body, an unreadable transaction id or an oversize body', async () => {
    await seedKofi();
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
      const response = await fetchCode(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json(), JSON.stringify(body)).toEqual({ error: 'malformed_body' });
    }
    const oversized = await fetchCode(undefined, {}, { raw: 'x'.repeat(MAX_EVENT_BYTES + 1) });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: 'body_too_large' });
    expect(await count('donation_codes')).toBe(0);
  });
});

describe('POST /kofi/code: minting a derived code', () => {
  it('answers 200 with the deterministic formatted code, stores only its hash and one row', async () => {
    await seedKofi();
    const derived = await deriveKofiDonationCode(KEY, TX);
    const captured = captureConsole();
    let response: Response;
    let body: Record<string, unknown>;
    try {
      response = await fetchCode({ kofi_transaction_id: TX });
      body = (await response.json()) as Record<string, unknown>;
    } finally {
      captured.restore();
    }

    expect(response.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['code']);
    expect(body.code).toBe(derived.code);
    expect(body.code).toMatch(OK_CODE);
    expect(JSON.stringify(body)).not.toContain(derived.hash);

    const rows = await codeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code_hash: derived.hash,
      amount: '5.00',
      created_at: expect.any(Number),
      kofi_transaction_id: TX,
      redeemed_at: null,
    });
    const canonical = derived.code.replaceAll('-', '');
    for (const value of Object.values(rows[0] ?? {})) {
      expect(String(value)).not.toContain(canonical);
      expect(String(value)).not.toContain(derived.code);
    }
    for (const line of captured.lines) {
      expect(line).not.toContain(canonical);
      expect(line).not.toContain(derived.code);
      expect(line).not.toContain(TOKEN);
    }

    // Repeating the fetch returns the same code and never a second row.
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const again = await fetchCode({ kofi_transaction_id: TX });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ code: derived.code });
    }
    expect(await codeRows()).toHaveLength(1);
  });

  it('derives different codes for different payments and stores one row for each', async () => {
    await seedKofi('tx-a');
    await seedKofi('tx-b');
    const a = await deriveKofiDonationCode(KEY, 'tx-a');
    const b = await deriveKofiDonationCode(KEY, 'tx-b');
    expect(a.code).not.toBe(b.code);

    const first = await fetchCode({ kofi_transaction_id: 'tx-a' });
    const second = await fetchCode({ kofi_transaction_id: 'tx-b' });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toEqual({ code: a.code });
    expect(await second.json()).toEqual({ code: b.code });
    expect((await codeRows()).map((row) => row.kofi_transaction_id)).toEqual(['tx-a', 'tx-b']);
  });

  it('mints one code row for one transaction even under a concurrent fetch', async () => {
    await seedKofi();
    const derived = await deriveKofiDonationCode(KEY, TX);
    const answers = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const response = await fetchCode({ kofi_transaction_id: TX });
        return { status: response.status, body: await response.json() };
      }),
    );
    for (const answer of answers) expect(answer).toEqual({ status: 200, body: { code: derived.code } });
    expect(await codeRows()).toHaveLength(1);
  });

  it('answers 404 not_claimable with no oracle for unknown, non-pending and already-claimed rows', async () => {
    await seedKofi('tx-no-email', { outcome: 'no_email' });
    await seedKofi('tx-ignored', { outcome: 'ignored:type' });
    await seedKofi('tx-claimed');
    await db()
      .prepare('UPDATE kofi_donations SET claimed_at = 1700000000000 WHERE kofi_transaction_id = ?')
      .bind('tx-claimed')
      .run();

    const targets = ['tx-unknown', 'tx-no-email', 'tx-ignored', 'tx-claimed'];
    for (const target of targets) {
      const response = await fetchCode({ kofi_transaction_id: target });
      expect(response.status, target).toBe(404);
      expect(await response.json(), target).toEqual({ error: 'not_claimable' });
    }
    expect(await count('donation_codes')).toBe(0);
  });

  it('answers 500 internal when the database fails so the fetch can be retried, without logging the code', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      prepare() {
        throw new Error('database unavailable');
      },
    };
    const response = await fetchCode({ kofi_transaction_id: TX }, { DB: broken });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal' });
    expect(consoleError).toHaveBeenCalled();
    for (const [, ...args] of consoleError.mock.calls) {
      expect(args.map(String).join(' ')).not.toMatch(/[0-9A-HJKMNP-TV-Z]{4}-/);
    }
  });

  it('refuses a changed key against an already-linked code rather than hand out a dead secret', async () => {
    await seedKofi();
    const first = await fetchCode({ kofi_transaction_id: TX });
    expect(first.status).toBe(200);
    const firstCode = ((await first.json()) as { code: string }).code;

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rotated = await fetchCode({ kofi_transaction_id: TX }, { KOFI_CODE_KEY: `${KEY}-rotated` });
    expect(rotated.status).toBe(500);
    expect(await rotated.json()).toEqual({ error: 'internal' });
    expect(consoleError).toHaveBeenCalled();
    expect(await codeRows()).toHaveLength(1);
    expect((await codeRows())[0]?.kofi_transaction_id).toBe(TX);
    expect(firstCode).toMatch(OK_CODE);
  });
});
