import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0004 from '../../../packages/core/migrations/0004_accounts.sql?raw';
import { encodeBase64url } from '../src/base64url';

/**
 * The authorization server's protocol surface in workerd. Google is never
 * called: each flow stubs `fetch` with the token response and the JWKS the
 * signature check reads. The client id and secret are the test bindings from
 * `vitest.config.ts`, not credentials.
 */

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const REDIRECT_URI = 'https://client.example/cb';
const CLIENT_STATE = 'client-state';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const db = env.DB;

const keyPair = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
const signingJwk = { ...publicJwk, kid: 'test-key' };

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function resetSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(statements(migration0001).map((statement) => db.prepare(statement)));
  await db.batch(statements(migration0004).map((statement) => db.prepare(statement)));
}

async function accountCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM accounts').first<{ count: number }>();
  return row?.count ?? 0;
}

async function registerClient(): Promise<string> {
  const response = await SELF.fetch('https://auth.syn-forge.com/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [REDIRECT_URI],
      client_name: 'Test client',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id?: unknown };
  expect(typeof body.client_id).toBe('string');
  return body.client_id as string;
}

function authorizeUrl(clientId: string, overrides: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: 'zotero.read zotero.write offline_access',
    state: CLIENT_STATE,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  });
  for (const [key, value] of Object.entries(overrides)) params.set(key, value);
  return `https://auth.syn-forge.com/authorize?${params.toString()}`;
}

function callbackUrl(code: string, state: string): string {
  const params = new URLSearchParams({ code, state });
  return `https://auth.syn-forge.com/auth/google/callback?${params.toString()}`;
}

async function googleIdToken(input: {
  nonce: string;
  audience?: string;
  subject?: string;
  email?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64url(
    new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })),
  );
  const claims = encodeBase64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: input.audience ?? CLIENT_ID,
        sub: input.subject ?? 'google-subject',
        email: input.email ?? 'reader@example.com',
        email_verified: true,
        iat: now,
        exp: now + 3600,
        nonce: input.nonce,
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

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

/** Google's two endpoints, stubbed; any other fetch is a test bug. */
async function stubGoogle(input: { nonce: string; audience?: string }): Promise<void> {
  const idToken = await googleIdToken(input);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: RequestInfo | URL) => {
      const url = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'test-access', token_type: 'Bearer', expires_in: 3600, id_token: idToken });
      }
      if (url === 'https://www.googleapis.com/oauth2/v3/certs') return jsonResponse({ keys: [signingJwk] });
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

function startOfFlow(location: string | null): { nonce: string; state: string } {
  const google = new URL(location ?? '');
  const nonce = google.searchParams.get('nonce');
  const state = google.searchParams.get('state');
  expect(google.origin).toBe('https://accounts.google.com');
  expect(nonce).toBeTruthy();
  expect(state).toBeTruthy();
  return { nonce: nonce ?? '', state: state ?? '' };
}

function extractPending(html: string): string | null {
  return /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? null;
}

interface CompletedFlow {
  account: { id: number; email: string | null };
  redirect: URL;
}

/** Authorize, sign in through the Google stub, consent, and return the client redirect. */
async function completeFlow(): Promise<CompletedFlow> {
  const clientId = await registerClient();
  const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
  expect(authorize.status).toBe(302);
  const { nonce, state } = startOfFlow(authorize.headers.get('location'));

  await stubGoogle({ nonce });
  const callback = await SELF.fetch(callbackUrl('test-code', state));
  expect(callback.status).toBe(200);
  const html = await callback.text();
  expect(html).toContain('Read your Zotero library');
  expect(html).toContain('Make changes to your Zotero library');

  const pending = extractPending(html);
  expect(pending).not.toBeNull();

  const account = await db
    .prepare('SELECT id, email FROM accounts ORDER BY id DESC LIMIT 1')
    .first<{ id: number; email: string | null }>();
  expect(account).not.toBeNull();

  const consent = await SELF.fetch('https://auth.syn-forge.com/authorize/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pending: pending ?? '', decision: 'approve' }).toString(),
  });
  expect(consent.status).toBe(302);

  return {
    account: account as { id: number; email: string | null },
    redirect: new URL(consent.headers.get('location') ?? ''),
  };
}

describe('authorization server', () => {
  beforeEach(async () => {
    await resetSchema();
    vi.unstubAllGlobals();
  });

  it('case 1: discovery names the authorization, token and registration endpoints with S256 only', async () => {
    const response = await SELF.fetch('https://auth.syn-forge.com/.well-known/oauth-authorization-server');
    expect(response.status).toBe(200);

    const document = (await response.json()) as Record<string, unknown>;
    expect(document.issuer).toBe('https://auth.syn-forge.com');
    expect(document.authorization_endpoint).toBe('https://auth.syn-forge.com/authorize');
    expect(document.token_endpoint).toBe('https://auth.syn-forge.com/oauth/token');
    expect(document.registration_endpoint).toBe('https://auth.syn-forge.com/oauth/register');
    expect(document.code_challenge_methods_supported).toEqual(['S256']);
  });

  it('case 2: dynamic registration returns 201 with a public client and no secret', async () => {
    const response = await SELF.fetch('https://auth.syn-forge.com/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [REDIRECT_URI],
        client_name: 'Test client',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      client_id?: unknown;
      client_secret?: unknown;
      token_endpoint_auth_method?: unknown;
    };
    expect(typeof body.client_id).toBe('string');
    expect(body.client_secret).toBeUndefined();
    expect(body.token_endpoint_auth_method).toBe('none');
  });

  it('case 3: an unknown client_id is refused', async () => {
    const response = await SELF.fetch(authorizeUrl('not-a-registered-client'));
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/invalid client_id/i);
  });

  it('case 4: a plain code challenge method is refused', async () => {
    const clientId = await registerClient();
    const response = await SELF.fetch(authorizeUrl(clientId, { code_challenge_method: 'plain' }), {
      redirect: 'manual',
    });

    expect(response.status).toBe(302);
    const redirect = new URL(response.headers.get('location') ?? '');
    expect(redirect.origin).toBe('https://client.example');
    expect(redirect.searchParams.get('error')).toBe('invalid_request');
    expect(redirect.searchParams.get('error_description')).toMatch(/plain/i);
  });

  it('case 5: a tampered state is refused and creates no account', async () => {
    const clientId = await registerClient();
    const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
    const { nonce, state } = startOfFlow(authorize.headers.get('location'));
    await stubGoogle({ nonce });

    const last = state.at(-1) ?? 'A';
    const tampered = `${state.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;
    const response = await SELF.fetch(callbackUrl('test-code', tampered));

    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/could not be verified/i);
    await expect(accountCount()).resolves.toBe(0);
  });

  it('case 6: a valid callback creates the account and completes to a code', async () => {
    const { account, redirect } = await completeFlow();

    expect(account.email).toBe('reader@example.com');
    expect(redirect.origin).toBe('https://client.example');
    expect(redirect.pathname).toBe('/cb');
    expect(redirect.searchParams.get('code')).toBeTruthy();
    expect(redirect.searchParams.get('state')).toBe(CLIENT_STATE);
  });

  it('case 7: the authorization response carries iss', async () => {
    const { redirect } = await completeFlow();
    expect(redirect.searchParams.get('iss')).toBe('https://auth.syn-forge.com');
  });

  it('case 8: an id_token minted for another client is refused', async () => {
    const clientId = await registerClient();
    const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
    const { nonce, state } = startOfFlow(authorize.headers.get('location'));
    await stubGoogle({ nonce, audience: 'someone-else.apps.googleusercontent.com' });

    const response = await SELF.fetch(callbackUrl('test-code', state));

    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/another client/i);
    await expect(accountCount()).resolves.toBe(0);
  });
});
