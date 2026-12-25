import { env, SELF } from 'cloudflare:test';
import { MAILJET_SEND_URL, RETENTION_DAYS } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0004 from '../../../packages/core/migrations/0004_accounts.sql?raw';
import migration0007 from '../../../packages/core/migrations/0007_audit_events.sql?raw';
import migration0008 from '../../../packages/core/migrations/0008_donations.sql?raw';
import migration0009 from '../../../packages/core/migrations/0009_connect_sessions.sql?raw';
import migration0012 from '../../../packages/core/migrations/0012_audit_credential_rotated.sql?raw';
import migration0017 from '../../../packages/core/migrations/0017_audit_suspension.sql?raw';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import migration0028 from '../../../packages/core/migrations/0028_account_deletion.sql?raw';
import { decodeBase64url, encodeBase64url } from '../src/base64url';
import AuthWorker from '../src/index';
import {
  CONNECT_SESSION_IDLE_SECONDS,
  CONNECT_SESSION_KV_COPY_SECONDS,
  CONNECT_SESSION_MAX_SECONDS,
  CONNECT_SESSION_RENEW_STEP_SECONDS,
  consumeConnectState,
  createConnectSession,
  createConnectState,
  SessionStoreUnavailable,
  sessionCookie,
  verifyConnectState,
} from '../src/session';
import { signValue } from '../src/state';

/**
 * The Connect sign-in in workerd. Google is stubbed with one `fetch` router.
 *
 * The key endpoints are not here: they live in `apps/mcp`, where the keyring is.
 * These cases prove the opaque session id, its KV record and the
 * `validateConnectSession` RPC that Worker asks.
 */

const ISSUER = 'https://auth.syn-forge.com';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const STATE_SECRET = 'test-client-secret';
const DASHBOARD = 'https://dash.eisora.syn-forge.com/';
const DASHBOARD_CONNECT = 'https://dash.eisora.syn-forge.com/connect';

const db = env.DB;
const worker = new AuthWorker({} as ExecutionContext, env as unknown as Env);

const keyPair = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
const signingJwk = { ...publicJwk, kid: 'test-key' };

let nonceForToken = '';

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** What the mailer was asked to send, one parsed message per provider call. */
const mailjetMessages: { To: { Email: string }[]; Subject: string; TextPart: string; HTMLPart: string }[] = [];
const MAILJET_SUCCESS =
  '{"Messages":[{"Status":"success","To":[{"Email":"reader@example.com","MessageID":1,"MessageUUID":"u"}]}]}';

async function welcomeRows(): Promise<
  { tenant_id: string; template: string; idempotency_key: string; status: string }[]
> {
  return (
    await db.prepare('SELECT tenant_id, template, idempotency_key, status FROM email_log ORDER BY id').all<{
      tenant_id: string;
      template: string;
      idempotency_key: string;
      status: string;
    }>()
  ).results;
}

async function resetSchema(): Promise<void> {
  mailjetMessages.length = 0;
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS email_log'),
    db.prepare('DROP TABLE IF EXISTS connect_sessions'),
    db.prepare('DROP TABLE IF EXISTS connect_states'),
    db.prepare('DROP TABLE IF EXISTS audit_events'),
    db.prepare('DROP TABLE IF EXISTS donation_events'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(statements(migration0001).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0004).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0007).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0008).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0012).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0017).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0009).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0021).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0028).map((statement) => db.prepare(statement)));
}

async function accountCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM accounts').first<{ count: number }>();
  return row?.count ?? 0;
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

async function googleIdToken(nonce: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64url(
    new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })),
  );
  const claims = encodeBase64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: CLIENT_ID,
        sub: 'google-subject',
        email: 'reader@example.com',
        email_verified: true,
        iat: now,
        exp: now + 3600,
        nonce,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    new TextEncoder().encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${encodeBase64url(new Uint8Array(signature))}`;
}

function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;

      if (url === MAILJET_SEND_URL) {
        const body = JSON.parse(String(init?.body)) as { Messages: (typeof mailjetMessages)[number][] };
        mailjetMessages.push(...body.Messages);
        return new Response(MAILJET_SUCCESS);
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        expect(nonceForToken).not.toBe('');
        return jsonResponse({
          access_token: 'test-access',
          token_type: 'Bearer',
          id_token: await googleIdToken(nonceForToken),
        });
      }
      if (url === 'https://www.googleapis.com/oauth2/v3/certs') return jsonResponse({ keys: [signingJwk] });
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

function tamperSignature(value: string): string {
  const dot = value.lastIndexOf('.');
  const signature = value.slice(dot + 1);
  const first = signature[0] === 'A' ? 'B' : 'A';
  return `${value.slice(0, dot + 1)}${first}${signature.slice(1)}`;
}

function callbackUrl(state: string): string {
  return `${ISSUER}/connect/callback?${new URLSearchParams({ code: 'test-code', state }).toString()}`;
}

function decodeState(state: string): { id: string; nonce: string; exp: number } {
  const body = state.split('.')[0] ?? '';
  return JSON.parse(new TextDecoder().decode(decodeBase64url(body))) as { id: string; nonce: string; exp: number };
}

async function hashNonce(value: string): Promise<string> {
  return encodeBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

/** The D1 copy of a session: keyed by the hash of the id, so the id itself is never in the table. */
async function d1Session(id: string): Promise<{ account_id: number; signed_in_at: number; expires_at: number } | null> {
  return db
    .prepare('SELECT account_id, signed_in_at, expires_at FROM connect_sessions WHERE id_hash = ?')
    .bind(await hashNonce(id))
    .first<{ account_id: number; signed_in_at: number; expires_at: number }>();
}

async function startSignIn(
  query = '',
): Promise<{ state: string; nonce: string; nonceCookie: string; browserNonce: string }> {
  const start = await SELF.fetch(`${ISSUER}/connect/signin${query}`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  const location = new URL(start.headers.get('location') ?? '');
  expect(location.origin).toBe('https://accounts.google.com');

  const state = location.searchParams.get('state') ?? '';
  const nonce = location.searchParams.get('nonce') ?? '';
  expect(state).toBeTruthy();
  expect(nonce).toBeTruthy();
  expect(decodeState(state).nonce).toBe(nonce);
  nonceForToken = nonce;

  const setCookie = start.headers.get('set-cookie') ?? '';
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/Secure/i);
  expect(setCookie).toMatch(/SameSite=Lax/i);
  expect(setCookie).toMatch(/Path=\/connect/i);
  expect(setCookie).toMatch(/Max-Age=600/i);
  const nonceCookie = setCookie.split(';')[0] ?? '';
  expect(nonceCookie.startsWith('connect_nonce=')).toBe(true);

  return { state, nonce, nonceCookie, browserNonce: nonceCookie.slice('connect_nonce='.length) };
}

async function signIn(query = ''): Promise<{
  cookie: string;
  sessionId: string;
  accountId: number;
  destination: string;
  state: string;
  nonceCookie: string;
}> {
  const { state, nonceCookie } = await startSignIn(query);

  const callback = await SELF.fetch(callbackUrl(state), { headers: { cookie: nonceCookie }, redirect: 'manual' });
  expect(callback.status).toBe(302);

  const setCookie = callback.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/Secure/i);
  expect(setCookie).toMatch(/SameSite=Lax/i);
  expect(setCookie).toMatch(/Path=\//i);
  expect(setCookie).toMatch(/Domain=syn-forge\.com/i);
  expect(setCookie).toMatch(/Max-Age=31536000/i);

  const cookie = (setCookie ?? '').split(';')[0] ?? '';
  expect(cookie.startsWith('connect_session=')).toBe(true);
  const sessionId = cookie.slice('connect_session='.length);
  expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);

  const account = await db.prepare('SELECT id FROM accounts ORDER BY id DESC LIMIT 1').first<{ id: number }>();
  expect(account).not.toBeNull();

  return {
    cookie,
    sessionId,
    accountId: account?.id ?? 0,
    destination: callback.headers.get('location') ?? '',
    state,
    nonceCookie,
  };
}

beforeEach(async () => {
  await resetSchema();
  nonceForToken = '';
  vi.unstubAllGlobals();
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('connect sign-in', () => {
  it('answers GET /connect with 404 and writes nothing', async () => {
    const response = await SELF.fetch(`${ISSUER}/connect`, { redirect: 'manual' });
    expect(response.status).toBe(404);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('refuses a callback with a tampered state and writes no account', async () => {
    const start = await SELF.fetch(`${ISSUER}/connect/signin`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';

    const response = await SELF.fetch(callbackUrl(tamperSignature(state)), { redirect: 'manual' });
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('refuses a state signed for the consent purpose', async () => {
    const state = await signValue(STATE_SECRET, 'consent', {
      nonce: 'test-nonce',
      exp: Math.floor(Date.now() / 1000) + 600,
    });

    const response = await SELF.fetch(callbackUrl(state), { redirect: 'manual' });
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('accepts the session a valid sign-in sets', async () => {
    const { sessionId, accountId } = await signIn();
    await expect(worker.validateConnectSession(sessionId)).resolves.toEqual({ accountId });
  });

  it('treats a session id altered in the cookie as unknown', async () => {
    const { sessionId } = await signIn();
    const altered = `${sessionId[0] === 'A' ? 'B' : 'A'}${sessionId.slice(1)}`;

    await expect(worker.validateConnectSession(altered)).resolves.toBeNull();
  });

  it('sends a sign-in with no return URL to the dashboard Connect page', async () => {
    const { destination } = await signIn();
    expect(destination).toBe(DASHBOARD_CONNECT);
  });

  it('sends the browser back to the dashboard when sign-in carried an allowed return URL', async () => {
    const { destination, cookie } = await signIn(`?return=${encodeURIComponent(DASHBOARD)}`);
    expect(destination).toBe(DASHBOARD);
    expect(cookie.startsWith('connect_session=')).toBe(true);
  });

  it('ignores a return URL that is not on the allow-list and lands on the dashboard Connect page', async () => {
    for (const hostile of [
      'https://evil.example/',
      'https://dash.eisora.syn-forge.com.evil.example/',
      'https://dash.eisora.syn-forge.com@evil.example/',
      'http://127.0.0.1:3101/',
      '/connect',
      'javascript:alert(1)',
    ]) {
      await resetSchema();
      const { destination } = await signIn(`?return=${encodeURIComponent(hostile)}`);
      expect(destination, hostile).toBe(DASHBOARD_CONNECT);
    }
  });

  it('does not put an unlisted return URL into the state it sends to Google', async () => {
    const start = await SELF.fetch(`${ISSUER}/connect/signin?return=${encodeURIComponent('https://evil.example/')}`, {
      redirect: 'manual',
    });
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    expect(atob(state.split('.')[0]?.replaceAll('-', '+').replaceAll('_', '/') ?? '')).not.toContain('evil.example');
  });

  it('follows a return URL only if it is still allowed when the callback arrives', async () => {
    // A record and signed state naming a foreign URL, as a bug or a leaked secret could produce.
    const id = 'forged-state-id-0001';
    const nonce = 'forged-nonce';
    const browserNonce = 'forged-browser-nonce';
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const nonceHash = await hashNonce(browserNonce);
    nonceForToken = nonce;
    await env.OAUTH_KV.put(
      `connect_state:${id}`,
      JSON.stringify({
        returnTo: 'https://evil.example/',
        nonceHash,
        expiresAt,
      }),
      { expirationTtl: 600 },
    );
    await db
      .prepare('INSERT INTO connect_states (id_hash, return_to, nonce_hash, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await hashNonce(id), 'https://evil.example/', nonceHash, expiresAt)
      .run();
    const state = await signValue(STATE_SECRET, 'connect_session', {
      id,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const response = await SELF.fetch(callbackUrl(state), {
      headers: { cookie: `connect_nonce=${browserNonce}` },
      redirect: 'manual',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(DASHBOARD_CONNECT);
  });

  it('answers CORS on /connect for the dashboard origin only, with credentials', async () => {
    const allowed = await SELF.fetch(`${ISSUER}/connect`, {
      headers: { origin: 'https://dash.eisora.syn-forge.com' },
      redirect: 'manual',
    });
    expect(allowed.status).toBe(404);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://dash.eisora.syn-forge.com');
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
    expect(allowed.headers.get('vary')).toMatch(/Origin/);

    for (const origin of ['https://evil.example', 'http://127.0.0.1:3101', 'null']) {
      const refused = await SELF.fetch(`${ISSUER}/connect`, { headers: { origin }, redirect: 'manual' });
      expect(refused.status, origin).toBe(404);
      expect(refused.headers.get('access-control-allow-origin'), origin).toBeNull();
      expect(refused.headers.get('access-control-allow-credentials'), origin).toBeNull();
      expect(refused.headers.get('vary'), origin).toMatch(/Origin/);
    }
  });

  it('answers the /connect preflight for the dashboard and gives any other origin nothing', async () => {
    const allowed = await SELF.fetch(`${ISSUER}/connect`, {
      method: 'OPTIONS',
      headers: { origin: 'https://dash.eisora.syn-forge.com', 'access-control-request-method': 'GET' },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://dash.eisora.syn-forge.com');
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');

    const refused = await SELF.fetch(`${ISSUER}/connect`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    expect(refused.status).toBe(404);
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('puts no CORS headers on the sign-in navigation', async () => {
    const response = await SELF.fetch(`${ISSUER}/connect/signin`, {
      headers: { origin: 'https://dash.eisora.syn-forge.com' },
      redirect: 'manual',
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('validateConnectSession returns the account for a live id and null after expiry', async () => {
    const { sessionId, accountId } = await signIn();

    await expect(worker.validateConnectSession(sessionId)).resolves.toEqual({ accountId });

    const expiredId = 'expired-session-id-0001';
    await env.OAUTH_KV.put(
      `connect_session:${expiredId}`,
      JSON.stringify({ accountId, expiresAt: Math.floor(Date.now() / 1000) - 1 }),
    );
    await expect(worker.validateConnectSession(expiredId)).resolves.toBeNull();
    await expect(worker.validateConnectSession('unknown-session-id-0001')).resolves.toBeNull();
  });

  describe('a session slides while it is used, and never past a year (issue #76)', () => {
    const DAY = 24 * 60 * 60;
    const nowSeconds = () => Math.floor(Date.now() / 1000);

    interface Stored {
      accountId: number;
      expiresAt: number;
      signedInAt?: number;
    }

    async function readRecord(id: string): Promise<Stored> {
      return JSON.parse((await env.OAUTH_KV.get(`connect_session:${id}`)) ?? 'null') as Stored;
    }

    /** The KV key's own expiry, in unix seconds: what actually makes the record disappear. */
    async function kvExpiry(id: string): Promise<number | undefined> {
      const listed = await env.OAUTH_KV.list({ prefix: `connect_session:${id}` });
      return listed.keys.find((key) => key.name === `connect_session:${id}`)?.expiration;
    }

    /** A live session whose sign-in and end the test chooses, written straight to the store. */
    async function seeded(signedInDaysAgo: number, endsInSeconds: number, signedIn: boolean = true): Promise<string> {
      const { accountId } = await signIn();
      const id = `slide-${crypto.randomUUID()}`;
      const record: Stored = { accountId, expiresAt: nowSeconds() + endsInSeconds };
      if (signedIn) record.signedInAt = nowSeconds() - signedInDaysAgo * DAY;
      await env.OAUTH_KV.put(`connect_session:${id}`, JSON.stringify(record), {
        expirationTtl: Math.max(60, endsInSeconds),
      });
      return id;
    }

    it('starts with a thirty-day idle window, the sign-in time on the record, and a cookie that lasts the cap', async () => {
      const before = nowSeconds();
      const { sessionId } = await signIn();
      const after = nowSeconds();

      const record = await readRecord(sessionId);
      expect(record.signedInAt).toBeGreaterThanOrEqual(before);
      expect(record.signedInAt).toBeLessThanOrEqual(after);
      expect(record.expiresAt).toBe((record.signedInAt ?? 0) + 30 * DAY);
      expect(CONNECT_SESSION_IDLE_SECONDS).toBe(30 * DAY);
      expect(CONNECT_SESSION_MAX_SECONDS).toBe(365 * DAY);
      expect(sessionCookie('https://auth.syn-forge.com', 'x')).toContain(`Max-Age=${365 * DAY}`);
    });

    it('using a session pushes its end back out to thirty days from now, in the record and in D1', async () => {
      const id = await seeded(10, 5 * DAY);

      await worker.validateConnectSession(id);

      const record = await readRecord(id);
      expect(record.expiresAt).toBeGreaterThanOrEqual(nowSeconds() + 30 * DAY - 5);
      expect(record.expiresAt).toBeLessThanOrEqual(nowSeconds() + 30 * DAY + 5);
      expect(record.signedInAt).toBeLessThan(nowSeconds() - 9 * DAY);
      // D1 holds the real end; KV is the fast copy and lives a day, rebuilt from D1 when it lapses (issue #79).
      const row = await d1Session(id);
      expect(row?.expires_at).toBe(record.expiresAt);
      const expiry = await kvExpiry(id);
      expect(expiry).toBeGreaterThanOrEqual(nowSeconds() + DAY - 5);
      expect(expiry).toBeLessThanOrEqual(nowSeconds() + DAY + 5);
    });

    it('never renews past a year from sign-in, however recently it was used', async () => {
      const id = await seeded(360, 3600);

      await worker.validateConnectSession(id);

      const record = await readRecord(id);
      const cap = (record.signedInAt ?? 0) + 365 * DAY;
      expect(record.expiresAt).toBe(cap);
      expect(cap - nowSeconds()).toBeLessThan(6 * DAY);
      expect(await kvExpiry(id)).toBeLessThanOrEqual(cap + 5);
    });

    it('does not write on every request: a renewal that would move the end by under a day is skipped', async () => {
      const id = await seeded(1, 30 * DAY - CONNECT_SESSION_RENEW_STEP_SECONDS / 2);
      const before = await readRecord(id);

      await expect(worker.validateConnectSession(id)).resolves.toEqual({ accountId: before.accountId });

      expect((await readRecord(id)).expiresAt).toBe(before.expiresAt);
    });

    it('does not bring a lapsed session back to life, and does not renew it by looking at it', async () => {
      const id = await seeded(40, 60);
      const { accountId } = await readRecord(id);
      await env.OAUTH_KV.put(
        `connect_session:${id}`,
        JSON.stringify({ accountId, expiresAt: nowSeconds() - 10, signedInAt: nowSeconds() - 40 * DAY }),
      );

      await expect(worker.validateConnectSession(id)).resolves.toBeNull();

      expect((await readRecord(id)).expiresAt).toBeLessThan(nowSeconds());
    });

    it('leaves a record written before sliding to run out as it was written', async () => {
      const id = await seeded(0, 20 * 60, false);
      const before = await readRecord(id);

      await expect(worker.validateConnectSession(id)).resolves.toEqual({ accountId: before.accountId });

      expect((await readRecord(id)).expiresAt).toBe(before.expiresAt);
    });

    it('signing out still ends it at once, however far it had slid', async () => {
      const id = await seeded(100, 29 * DAY);
      await worker.endConnectSession(id);

      await expect(worker.validateConnectSession(id)).resolves.toBeNull();
    });

    it('makes sign-out win against a renewal already in flight (issue #389)', async () => {
      const id = await seeded(10, 5 * DAY);
      let releaseRenewal: () => void = () => {};
      const renewalGate = new Promise<void>((resolve) => {
        releaseRenewal = resolve;
      });
      let signalRenewal: () => void = () => {};
      const renewalStarted = new Promise<void>((resolve) => {
        signalRenewal = resolve;
      });
      const gatedDb = new Proxy(env.DB, {
        get(target, property) {
          if (property === 'prepare') {
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (!sql.includes('INSERT INTO connect_sessions') || !sql.includes('ON CONFLICT')) return statement;
              const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
                new Proxy(stmt, {
                  get(inner, prop) {
                    const pause = async (execute: () => Promise<unknown>) => {
                      signalRenewal();
                      await renewalGate;
                      return execute();
                    };
                    if (prop === 'all') return async () => pause(() => inner.all());
                    if (prop === 'run') return async () => pause(() => inner.run());
                    if (prop === 'bind') {
                      return (...args: unknown[]) =>
                        wrap((inner.bind as (...values: unknown[]) => D1PreparedStatement)(...args));
                    }
                    const value = Reflect.get(inner, prop) as unknown;
                    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
                  },
                });
              return wrap(statement);
            };
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const gatedWorker = new AuthWorker(
        {} as ExecutionContext,
        {
          ...env,
          DB: gatedDb,
        } as unknown as Env,
      );

      // The validation pauses on its renewal write; sign-out runs and completes while it is paused.
      const validating = gatedWorker.validateConnectSession(id);
      await renewalStarted;
      await expect(gatedWorker.endConnectSession(id)).resolves.toBeUndefined();
      await expect(gatedWorker.validateConnectSession(id)).resolves.toBeNull();

      releaseRenewal();
      await expect(validating).resolves.toBeNull();

      // Neither store gets the session back: the D1 ledger holds a revocation tombstone and KV has no copy.
      await expect(env.OAUTH_KV.get(`connect_session:${id}`)).resolves.toBeNull();
      const row = await d1Session(id);
      expect(row?.expires_at).toBe(0);
    });

    it('makes sign-out win when a renewal has written D1 and is paused before its KV put (issue #389)', async () => {
      const id = await seeded(10, 5 * DAY);
      const sessionKey = `connect_session:${id}`;
      let releaseKvPut: () => void = () => {};
      const kvPutGate = new Promise<void>((resolve) => {
        releaseKvPut = resolve;
      });
      let signalKvPut: () => void = () => {};
      const kvPutStarted = new Promise<void>((resolve) => {
        signalKvPut = resolve;
      });
      const gatedKv = new Proxy(env.OAUTH_KV, {
        get(target, property) {
          if (property === 'put') {
            return async (
              key: string,
              value: string,
              options?: { expiration?: number; expirationTtl?: number; metadata?: unknown },
            ) => {
              if (key === sessionKey) {
                signalKvPut();
                await kvPutGate;
              }
              return target.put(key, value, options);
            };
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const gatedWorker = new AuthWorker(
        {} as ExecutionContext,
        {
          ...env,
          OAUTH_KV: gatedKv,
        } as unknown as Env,
      );

      // The renewal's D1 upsert has landed; it pauses before writing KV, and sign-out completes meanwhile.
      const validating = gatedWorker.validateConnectSession(id);
      await kvPutStarted;
      await expect(gatedWorker.endConnectSession(id)).resolves.toBeUndefined();

      releaseKvPut();
      await expect(validating).resolves.toBeNull();

      // The delayed KV put is cleaned up: the old cookie no longer validates and no live copy survives.
      await expect(env.OAUTH_KV.get(sessionKey)).resolves.toBeNull();
      await expect(gatedWorker.validateConnectSession(id)).resolves.toBeNull();
      const row = await d1Session(id);
      expect(row?.expires_at).toBe(0);
    });
  });

  it('endConnectSession makes a live id unknown at once, and ending it again or an unknown id is quiet', async () => {
    const { sessionId, accountId } = await signIn();
    const { sessionId: other, accountId: otherAccount } = await signIn();
    await expect(worker.validateConnectSession(sessionId)).resolves.toEqual({ accountId });

    await worker.endConnectSession(sessionId);

    await expect(worker.validateConnectSession(sessionId)).resolves.toBeNull();
    expect(await env.OAUTH_KV.get(`connect_session:${sessionId}`)).toBeNull();
    // Another person's session is not touched.
    await expect(worker.validateConnectSession(other)).resolves.toEqual({ accountId: otherAccount });

    await expect(worker.endConnectSession(sessionId)).resolves.toBeUndefined();
    await expect(worker.endConnectSession('unknown-session-id-0001')).resolves.toBeUndefined();
    await expect(worker.endConnectSession('../not a session id')).resolves.toBeUndefined();
  });

  it('completes a valid sign-in and sets the session cookie', async () => {
    const { cookie, sessionId, accountId, destination } = await signIn();
    expect(destination).toBe(DASHBOARD_CONNECT);
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.startsWith('connect_session=')).toBe(true);
    await expect(accountCount()).resolves.toBe(1);
    await expect(worker.validateConnectSession(sessionId)).resolves.toEqual({ accountId });
  });

  it('sends the welcome at the first sign-in, before any key exists, and a returning sign-in sends nothing (issue #249)', async () => {
    const { accountId } = await signIn();

    expect(mailjetMessages).toHaveLength(1);
    expect(mailjetMessages[0]?.To).toEqual([{ Email: 'reader@example.com' }]);
    expect(mailjetMessages[0]?.Subject).toBe('Welcome to Eisora');
    for (const part of [mailjetMessages[0]?.TextPart, mailjetMessages[0]?.HTMLPart]) {
      expect(part).toContain('https://zotero-mcp.syn-forge.com/mcp');
      expect(part).toContain(`${RETENTION_DAYS} days`);
    }
    const key = await db.prepare('SELECT COUNT(*) AS count FROM zotero_credentials').first<{ count: number }>();
    expect(key?.count).toBe(0);
    const claim = { tenant_id: `account:${accountId}`, template: 'welcome', idempotency_key: `welcome:${accountId}` };
    expect(await welcomeRows()).toEqual([{ ...claim, status: 'sent' }]);

    await signIn();
    await signIn();
    expect(mailjetMessages).toHaveLength(1);
    expect(await welcomeRows()).toEqual([{ ...claim, status: 'sent' }]);
  });

  it('still signs the person in when Mailjet is down, and spends the key rather than retrying', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const google = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url === MAILJET_SEND_URL) return new Response('unavailable', { status: 503 });
      return google(input, init);
    });

    const { accountId, destination } = await signIn();
    expect(destination).toBe(DASHBOARD_CONNECT);
    expect((await welcomeRows()).map((row) => row.status)).toEqual(['failed']);

    stubFetch();
    await signIn();
    expect(mailjetMessages).toHaveLength(0);
    expect(await welcomeRows()).toHaveLength(1);
    expect(accountId).toBeGreaterThan(0);
    consoleError.mockRestore();
  });

  it('refuses a replayed state and writes nothing the second time', async () => {
    const { state, nonceCookie } = await startSignIn();

    const first = await SELF.fetch(callbackUrl(state), { headers: { cookie: nonceCookie }, redirect: 'manual' });
    expect(first.status).toBe(302);
    expect(first.headers.get('set-cookie')).toMatch(/^connect_session=/);
    await expect(accountCount()).resolves.toBe(1);

    const second = await SELF.fetch(callbackUrl(state), { headers: { cookie: nonceCookie }, redirect: 'manual' });
    expect(second.status).toBe(400);
    expect(second.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(1);
  });

  it('refuses a callback with no connect_nonce cookie even when the state is valid', async () => {
    const { state } = await startSignIn();

    const response = await SELF.fetch(callbackUrl(state), { redirect: 'manual' });
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('refuses a connect_nonce cookie minted by a different sign-in', async () => {
    const first = await startSignIn();
    const second = await startSignIn();

    const response = await SELF.fetch(callbackUrl(first.state), {
      headers: { cookie: second.nonceCookie },
      redirect: 'manual',
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('refuses a connect_nonce cookie that does not match the state, before any exchange', async () => {
    const start = await startSignIn();
    // Same length, same alphabet, different value: only the hash comparison can refuse this.
    const wrongFirst = start.browserNonce[0] === 'A' ? 'B' : 'A';
    const wrongCookie = `connect_nonce=${wrongFirst}${start.browserNonce.slice(1)}`;

    const response = await SELF.fetch(callbackUrl(start.state), {
      headers: { cookie: wrongCookie },
      redirect: 'manual',
    });

    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);

    // The refusal has to come from the cookie check, not from a later upstream failure:
    // a 400 that both paths produce would keep passing with the comparison deleted.
    const tokenCalls = vi
      .mocked(fetch)
      .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
      .filter((url) => url === 'https://oauth2.googleapis.com/token');
    expect(tokenCalls).toHaveLength(0);
  });

  it('does not burn the state when a callback carries a foreign connect_nonce cookie (issue #378)', async () => {
    const { state, nonceCookie, browserNonce } = await startSignIn();
    const wrongFirst = browserNonce[0] === 'A' ? 'B' : 'A';
    const wrong = await SELF.fetch(callbackUrl(state), {
      headers: { cookie: `connect_nonce=${wrongFirst}${browserNonce.slice(1)}` },
      redirect: 'manual',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);

    // The legitimate browser can still complete the same sign-in after the refused attempt.
    const right = await SELF.fetch(callbackUrl(state), { headers: { cookie: nonceCookie }, redirect: 'manual' });
    expect(right.status).toBe(302);
    expect(right.headers.get('set-cookie')).toMatch(/^connect_session=/);
    await expect(accountCount()).resolves.toBe(1);
  });

  it('refuses a connect_state record that is expired or absent', async () => {
    const expiredStart = await startSignIn();
    const expiredId = decodeState(expiredStart.state).id;
    const expiredAt = Math.floor(Date.now() / 1000) - 1;
    const expiredHash = await hashNonce(expiredStart.browserNonce);
    await env.OAUTH_KV.put(
      `connect_state:${expiredId}`,
      JSON.stringify({
        returnTo: null,
        nonceHash: expiredHash,
        expiresAt: expiredAt,
      }),
    );
    await db
      .prepare('UPDATE connect_states SET expires_at = ? WHERE id_hash = ?')
      .bind(expiredAt, await hashNonce(expiredId))
      .run();
    const expired = await SELF.fetch(callbackUrl(expiredStart.state), {
      headers: { cookie: expiredStart.nonceCookie },
      redirect: 'manual',
    });
    expect(expired.status).toBe(400);
    expect(expired.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);

    // The same absence the replay path relies on, refused on its own: both the KV copy and the D1 ledger are gone.
    const missingStart = await startSignIn();
    const missingId = decodeState(missingStart.state).id;
    await env.OAUTH_KV.delete(`connect_state:${missingId}`);
    await db
      .prepare('DELETE FROM connect_states WHERE id_hash = ?')
      .bind(await hashNonce(missingId))
      .run();
    const absent = await SELF.fetch(callbackUrl(missingStart.state), {
      headers: { cookie: missingStart.nonceCookie },
      redirect: 'manual',
    });
    expect(absent.status).toBe(400);
    expect(absent.headers.get('set-cookie')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('deletes the connect_state record on a successful callback', async () => {
    const { state, nonceCookie } = await startSignIn();
    const key = `connect_state:${decodeState(state).id}`;
    await expect(env.OAUTH_KV.get(key)).resolves.not.toBeNull();

    const response = await SELF.fetch(callbackUrl(state), { headers: { cookie: nonceCookie }, redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('set-cookie')).toMatch(/^connect_session=/);
    await expect(env.OAUTH_KV.get(key)).resolves.toBeNull();
  });
});

describe('KV is the fast path and D1 answers when KV cannot (issue #79)', () => {
  const DAY = 24 * 60 * 60;
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  /** The real KV, except that the named operations are refused the way a daily limit refuses them. */
  function flakyKv(refused: Array<'get' | 'put' | 'delete'>): KVNamespace {
    return new Proxy(env.OAUTH_KV, {
      get(target, property) {
        if (typeof property === 'string' && (refused as string[]).includes(property)) {
          return async () => {
            throw new Error(`KV ${property} refused: daily limit exceeded`);
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** The real D1, except that every statement is refused. */
  function brokenDb(): D1Database {
    return new Proxy(env.DB, {
      get(target, property) {
        if (property === 'prepare' || property === 'batch') {
          return () => {
            throw new Error('D1 unavailable');
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  function workerWith(over: { OAUTH_KV?: KVNamespace; DB?: D1Database }): AuthWorker {
    return new AuthWorker({} as ExecutionContext, { ...env, ...over } as unknown as Env);
  }

  async function kvExpiry(id: string): Promise<number | undefined> {
    const listed = await env.OAUTH_KV.list({ prefix: `connect_session:${id}` });
    return listed.keys.find((key) => key.name === `connect_session:${id}`)?.expiration;
  }

  async function rowCount(table: 'connect_sessions' | 'connect_states'): Promise<number> {
    const row = await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<{ count: number }>();
    return row?.count ?? 0;
  }

  /** A live session that exists only in KV, as one written before the fallback did. */
  async function kvOnlySession(signedInDaysAgo: number, endsInSeconds: number): Promise<string> {
    const { accountId } = await signIn();
    const id = `kvonly-${crypto.randomUUID()}`;
    await env.OAUTH_KV.put(
      `connect_session:${id}`,
      JSON.stringify({
        accountId,
        expiresAt: nowSeconds() + endsInSeconds,
        signedInAt: nowSeconds() - signedInDaysAgo * DAY,
      }),
      { expirationTtl: Math.max(60, endsInSeconds) },
    );
    return id;
  }

  describe('sessions', () => {
    it('a sign-in leaves a D1 copy keyed by the hash of the id, so the table holds no id a browser could present', async () => {
      const { sessionId, accountId } = await signIn();

      const row = await d1Session(sessionId);
      expect(row?.account_id).toBe(accountId);
      const record = JSON.parse((await env.OAUTH_KV.get(`connect_session:${sessionId}`)) ?? 'null') as {
        expiresAt: number;
        signedInAt: number;
      };
      expect(row?.expires_at).toBe(record.expiresAt);
      expect(row?.signed_in_at).toBe(record.signedInAt);
      const everything = await db.prepare('SELECT * FROM connect_sessions').all();
      expect(JSON.stringify(everything.results)).not.toContain(sessionId);
    });

    it('keeps KV to a day-long copy while D1 holds the real end', async () => {
      const { sessionId } = await signIn();

      const expiry = await kvExpiry(sessionId);
      expect(expiry).toBeGreaterThanOrEqual(nowSeconds() + CONNECT_SESSION_KV_COPY_SECONDS - 5);
      expect(expiry).toBeLessThanOrEqual(nowSeconds() + CONNECT_SESSION_KV_COPY_SECONDS + 5);
      expect((await d1Session(sessionId))?.expires_at).toBeGreaterThanOrEqual(
        nowSeconds() + CONNECT_SESSION_IDLE_SECONDS - 5,
      );
    });

    it('with KV refusing every operation, a person can sign in, stay signed in and is told if sign-out did not finish', async () => {
      const down = workerWith({ OAUTH_KV: flakyKv(['get', 'put', 'delete']) });

      const start = await down.fetch(new Request(`${ISSUER}/connect/signin`, { redirect: 'manual' }));
      expect(start.status).toBe(302);
      const location = new URL(start.headers.get('location') ?? '');
      nonceForToken = location.searchParams.get('nonce') ?? '';
      const nonceCookie = (start.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      // The state could not go to KV, so it is in D1, and it is the one record there.
      await expect(rowCount('connect_states')).resolves.toBe(1);

      const callback = await down.fetch(
        new Request(callbackUrl(location.searchParams.get('state') ?? ''), {
          headers: { cookie: nonceCookie },
          redirect: 'manual',
        }),
      );
      expect(callback.status).toBe(302);
      const cookie = (callback.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const sessionId = cookie.slice('connect_session='.length);
      expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The state was used up, and the session exists in D1 only.
      await expect(rowCount('connect_states')).resolves.toBe(0);
      expect(await d1Session(sessionId)).not.toBeNull();
      await expect(env.OAUTH_KV.get(`connect_session:${sessionId}`)).resolves.toBeNull();

      const account = await db.prepare('SELECT id FROM accounts').first<{ id: number }>();
      await expect(down.validateConnectSession(sessionId)).resolves.toEqual({ accountId: account?.id });

      // Sign-out replaces the D1 row with a revocation tombstone and cannot reach KV, so it says so instead of
      // claiming it ended the session.
      await expect(down.endConnectSession(sessionId)).rejects.toThrow();
      const revoked = await d1Session(sessionId);
      expect(revoked?.expires_at).toBe(0);
      await expect(down.validateConnectSession(sessionId)).resolves.toBeNull();
    });

    it('a KV copy that lapsed comes back from D1, so the next request is the fast path again', async () => {
      const { sessionId, accountId } = await signIn();
      await env.OAUTH_KV.delete(`connect_session:${sessionId}`);

      await expect(worker.validateConnectSession(sessionId)).resolves.toEqual({ accountId });

      const expiry = await kvExpiry(sessionId);
      expect(expiry).toBeGreaterThan(nowSeconds());
      expect(expiry).toBeLessThanOrEqual(nowSeconds() + CONNECT_SESSION_KV_COPY_SECONDS + 5);
    });

    it('an unknown id is null with both stores healthy, and the same id is not a sign-out when neither can answer', async () => {
      await expect(worker.validateConnectSession('unknown-session-id-0001')).resolves.toBeNull();

      const dark = workerWith({ OAUTH_KV: flakyKv(['get', 'put', 'delete']), DB: brokenDb() });
      await expect(dark.validateConnectSession('unknown-session-id-0001')).rejects.toThrow();
    });

    it('answers 503 with Retry-After, not a refusal, when neither store can be used to finish a sign-in', async () => {
      const { state, nonceCookie } = await startSignIn();
      const dark = workerWith({ OAUTH_KV: flakyKv(['get', 'put', 'delete']), DB: brokenDb() });

      const callback = await dark.fetch(
        new Request(callbackUrl(state), { headers: { cookie: nonceCookie }, redirect: 'manual' }),
      );
      expect(callback.status).toBe(503);
      expect(callback.headers.get('retry-after')).toBe('5');
      expect(callback.headers.get('set-cookie')).toBeNull();

      const start = await dark.fetch(new Request(`${ISSUER}/connect/signin`, { redirect: 'manual' }));
      expect(start.status).toBe(503);
      expect(start.headers.get('retry-after')).toBe('5');
    });

    it('with D1 refusing, a new session lives in KV for its whole window, not the day-long copy', async () => {
      const { accountId } = await signIn();
      const id = await createConnectSession({ kv: env.OAUTH_KV, db: brokenDb() }, accountId);

      const expiry = await kvExpiry(id);
      expect(expiry).toBeGreaterThanOrEqual(nowSeconds() + CONNECT_SESSION_IDLE_SECONDS - 5);
      expect(await d1Session(id)).toBeNull();
    });

    it('with neither store accepting the write, creating a session is unavailable, not a cookie for nothing', async () => {
      const { accountId } = await signIn();
      await expect(createConnectSession({ kv: flakyKv(['put']), db: brokenDb() }, accountId)).rejects.toBeInstanceOf(
        SessionStoreUnavailable,
      );
    });

    it('renewal gives a session that only KV knew its D1 row, and keeps its KV copy to a day', async () => {
      const id = await kvOnlySession(10, 5 * DAY);
      expect(await d1Session(id)).toBeNull();

      await worker.validateConnectSession(id);

      const row = await d1Session(id);
      expect(row?.expires_at).toBeGreaterThanOrEqual(nowSeconds() + 30 * DAY - 5);
      expect(row?.signed_in_at).toBeLessThan(nowSeconds() - 9 * DAY);
      const expiry = await kvExpiry(id);
      expect(expiry).toBeLessThanOrEqual(nowSeconds() + CONNECT_SESSION_KV_COPY_SECONDS + 5);
    });

    it('when D1 refuses the renewal write, KV keeps the whole renewed window so the session cannot lapse early', async () => {
      const id = await kvOnlySession(10, 5 * DAY);
      const w = workerWith({ DB: brokenDb() });

      await expect(w.validateConnectSession(id)).resolves.not.toBeNull();

      const expiry = await kvExpiry(id);
      expect(expiry).toBeGreaterThanOrEqual(nowSeconds() + 30 * DAY - 5);
    });

    it('refuses a D1 row whose end has passed, and removes it', async () => {
      const { accountId } = await signIn();
      const id = `ended-${crypto.randomUUID()}`;
      await db
        .prepare('INSERT INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind(await hashNonce(id), accountId, nowSeconds() - 40 * DAY, nowSeconds() - 10)
        .run();

      await expect(worker.validateConnectSession(id)).resolves.toBeNull();
      expect(await d1Session(id)).toBeNull();
    });

    it('sweeps rows that have ended when a new session is written', async () => {
      const { accountId } = await signIn();
      await db
        .prepare('INSERT INTO connect_sessions (id_hash, account_id, signed_in_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind('stale-hash-0001', accountId, nowSeconds() - 40 * DAY, nowSeconds() - 10)
        .run();

      await signIn();

      const stale = await db
        .prepare("SELECT COUNT(*) AS count FROM connect_sessions WHERE id_hash = 'stale-hash-0001'")
        .first<{ count: number }>();
      expect(stale?.count).toBe(0);
    });

    it('sign-out is refused as incomplete when D1 cannot delete, even though KV did', async () => {
      const { sessionId } = await signIn();
      const w = workerWith({ DB: brokenDb() });

      await expect(w.endConnectSession(sessionId)).rejects.toThrow();
      await expect(env.OAUTH_KV.get(`connect_session:${sessionId}`)).resolves.toBeNull();
    });
  });

  describe('the one-use sign-in state', () => {
    it('is taken from D1 exactly once when two callbacks race for it', async () => {
      const stores = { kv: flakyKv(['put']), db: env.DB };
      const { state, browserNonce } = await createConnectState(stores, STATE_SECRET, null);
      const verified = await verifyConnectState(STATE_SECRET, state);
      expect(verified).not.toBeNull();
      await expect(rowCount('connect_states')).resolves.toBe(1);

      const results = await Promise.all([
        consumeConnectState({ kv: env.OAUTH_KV, db: env.DB }, verified?.id ?? '', browserNonce),
        consumeConnectState({ kv: env.OAUTH_KV, db: env.DB }, verified?.id ?? '', browserNonce),
      ]);

      expect(results.filter((result) => result !== null)).toHaveLength(1);
      await expect(rowCount('connect_states')).resolves.toBe(0);
    });

    it('keeps the return address and refuses a foreign browser, a late callback and a replay when it came from D1', async () => {
      const stores = { kv: flakyKv(['put']), db: env.DB };
      const returnTo = 'https://dash.eisora.syn-forge.com/connect';
      const taken = async (browserNonce: string | null, at?: number) => {
        const { state, browserNonce: own } = await createConnectState(stores, STATE_SECRET, returnTo);
        const id = (await verifyConnectState(STATE_SECRET, state))?.id ?? '';
        return { id, own, result: await consumeConnectState(stores, id, browserNonce ?? own, at) };
      };

      const ok = await taken(null);
      expect(ok.result).toEqual({ returnTo });
      await expect(consumeConnectState(stores, ok.id, ok.own)).resolves.toBeNull();

      const foreign = await taken('someone-elses-browser-nonce');
      expect(foreign.result).toBeNull();
      // A foreign cookie does not burn the state: the legitimate browser can still complete it (issue #378).
      await expect(rowCount('connect_states')).resolves.toBe(1);
      await expect(consumeConnectState(stores, foreign.id, foreign.own)).resolves.toEqual({ returnTo });

      const late = await taken(null, nowSeconds() + 601);
      expect(late.result).toBeNull();
    });

    it('is taken exactly once when two callbacks race with the KV fast path too (issue #377)', async () => {
      const stores = { kv: env.OAUTH_KV, db: env.DB };
      const returnTo = 'https://dash.eisora.syn-forge.com/connect';
      const { state, browserNonce } = await createConnectState(stores, STATE_SECRET, returnTo);
      const id = (await verifyConnectState(STATE_SECRET, state))?.id ?? '';
      await expect(env.OAUTH_KV.get(`connect_state:${id}`)).resolves.not.toBeNull();

      const results = await Promise.all([
        consumeConnectState(stores, id, browserNonce),
        consumeConnectState(stores, id, browserNonce),
      ]);

      expect(results.filter((result) => result !== null)).toHaveLength(1);
      expect(results.find((result) => result !== null)).toEqual({ returnTo });
      await expect(rowCount('connect_states')).resolves.toBe(0);
      await expect(env.OAUTH_KV.get(`connect_state:${id}`)).resolves.toBeNull();
    });

    it('refuses a foreign or missing browser nonce without burning the state (issue #378)', async () => {
      const stores = { kv: env.OAUTH_KV, db: env.DB };
      const { state, browserNonce } = await createConnectState(stores, STATE_SECRET, null);
      const id = (await verifyConnectState(STATE_SECRET, state))?.id ?? '';

      await expect(consumeConnectState(stores, id, 'someone-elses-browser-nonce')).resolves.toBeNull();
      await expect(consumeConnectState(stores, id, null)).resolves.toBeNull();
      await expect(rowCount('connect_states')).resolves.toBe(1);

      // The legitimate browser can still complete the sign-in after both refusals, once.
      await expect(consumeConnectState(stores, id, browserNonce)).resolves.toEqual({ returnTo: null });
      await expect(consumeConnectState(stores, id, browserNonce)).resolves.toBeNull();
    });

    it('succeeds when KV could not delete the copy, because D1 owns the one use', async () => {
      const stores = { kv: flakyKv(['delete']), db: env.DB };
      const { state, browserNonce } = await createConnectState(stores, STATE_SECRET, null);
      const id = (await verifyConnectState(STATE_SECRET, state))?.id ?? '';

      await expect(consumeConnectState(stores, id, browserNonce)).resolves.toEqual({ returnTo: null });
      // The dead KV copy is still there, but the D1 ledger refuses the replay.
      await expect(consumeConnectState(stores, id, browserNonce)).resolves.toBeNull();
    });

    it('is unavailable, not a refusal, when KV had nothing and D1 cannot be asked', async () => {
      await expect(
        consumeConnectState({ kv: env.OAUTH_KV, db: brokenDb() }, 'unknown-state-id-00001', 'nonce'),
      ).rejects.toBeInstanceOf(SessionStoreUnavailable);
    });

    it('sweeps states that have ended when a new one goes to D1', async () => {
      await db
        .prepare('INSERT INTO connect_states (id_hash, return_to, nonce_hash, expires_at) VALUES (?, ?, ?, ?)')
        .bind('stale-state-0001', null, 'x', nowSeconds() - 10)
        .run();

      await createConnectState({ kv: flakyKv(['put']), db: env.DB }, STATE_SECRET, null);

      const stale = await db
        .prepare("SELECT COUNT(*) AS count FROM connect_states WHERE id_hash = 'stale-state-0001'")
        .first<{ count: number }>();
      expect(stale?.count).toBe(0);
    });
  });
});

describe('account deletion sessions and grants (issue #324)', () => {
  it('refuses a pre-request session even against its stored copy, ends every device session, and keeps a pending session live through cancel', async () => {
    const first = await signIn();
    const second = await signIn();
    expect(second.accountId).toBe(first.accountId);
    const now = Date.now();
    await db
      .prepare('UPDATE accounts SET deletion_requested_at = ?, deletion_scheduled_for = ? WHERE id = ?')
      .bind(now, now + 7 * 24 * 60 * 60 * 1000, first.accountId)
      .run();

    // Both pre-request sessions still have their KV and D1 copies here, and neither may validate while pending.
    await expect(worker.validateConnectSession(first.sessionId)).resolves.toBeNull();
    await expect(worker.validateConnectSession(second.sessionId)).resolves.toBeNull();

    await worker.endAccountSessions(first.accountId);
    await expect(env.OAUTH_KV.get(`connect_session:${first.sessionId}`)).resolves.toBeNull();
    await expect(env.OAUTH_KV.get(`connect_session:${second.sessionId}`)).resolves.toBeNull();
    await expect(d1Session(first.sessionId)).resolves.toBeNull();
    await expect(d1Session(second.sessionId)).resolves.toBeNull();
    await expect(env.OAUTH_KV.get(`account_pending:${first.accountId}`)).resolves.not.toBeNull();

    // A later sign-in during the grace period creates a session marked pending, which validates.
    const pendingId = await createConnectSession({ kv: env.OAUTH_KV, db: env.DB }, first.accountId, true);
    await expect(worker.validateConnectSession(pendingId)).resolves.toEqual({ accountId: first.accountId });

    // Cancel clears the columns and marker; the pending session keeps working while the old ids stay dead.
    await db
      .prepare('UPDATE accounts SET deletion_requested_at = NULL, deletion_scheduled_for = NULL WHERE id = ?')
      .bind(first.accountId)
      .run();
    await worker.clearAccountPending(first.accountId);
    await expect(env.OAUTH_KV.get(`account_pending:${first.accountId}`)).resolves.toBeNull();
    await expect(worker.validateConnectSession(pendingId)).resolves.toEqual({ accountId: first.accountId });
    await expect(worker.validateConnectSession(first.sessionId)).resolves.toBeNull();
    await expect(worker.validateConnectSession(second.sessionId)).resolves.toBeNull();
  });

  it('lists and revokes only the account’s OAuth grants and their tokens through the provider API', async () => {
    const userId = 9001;
    const otherUser = 9002;
    const grant = (id: string) =>
      JSON.stringify({
        id,
        clientId: 'client-a',
        userId: String(userId),
        scope: ['zotero.read'],
        metadata: {},
        createdAt: 1000,
        expiresAt: 9999999999,
        redirectUri: 'https://client.example/cb',
        resource: 'https://zotero-mcp.syn-forge.com/mcp',
      });
    await env.OAUTH_KV.put(`grant:${userId}:g-one`, grant('g-one').replace('"userId":"9001"', `"userId":"${userId}"`));
    await env.OAUTH_KV.put(`grant:${userId}:g-two`, grant('g-two'));
    await env.OAUTH_KV.put(`token:${userId}:g-one:t-one`, '1');
    await env.OAUTH_KV.put(`token:${userId}:g-two:t-two`, '1');
    await env.OAUTH_KV.put(
      `grant:${otherUser}:g-other`,
      grant('g-other').replace('"userId":"9001"', `"userId":"${otherUser}"`),
    );
    await env.OAUTH_KV.put(`token:${otherUser}:g-other:t-other`, '1');

    await expect(worker.revokeAccountGrants(userId)).resolves.toBe(2);

    for (const key of [
      `grant:${userId}:g-one`,
      `grant:${userId}:g-two`,
      `token:${userId}:g-one:t-one`,
      `token:${userId}:g-two:t-two`,
    ]) {
      await expect(env.OAUTH_KV.get(key)).resolves.toBeNull();
    }
    await expect(env.OAUTH_KV.get(`grant:${otherUser}:g-other`)).resolves.not.toBeNull();
    await expect(env.OAUTH_KV.get(`token:${otherUser}:g-other:t-other`)).resolves.not.toBeNull();
    await env.OAUTH_KV.delete(`grant:${otherUser}:g-other`);
    await env.OAUTH_KV.delete(`token:${otherUser}:g-other:t-other`);
  });
});
