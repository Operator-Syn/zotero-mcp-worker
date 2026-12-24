import { env, SELF } from 'cloudflare:test';
import { MAILJET_SEND_URL, RETENTION_DAYS } from '@zmcp/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0004 from '../../../packages/core/migrations/0004_accounts.sql?raw';
import migration0007 from '../../../packages/core/migrations/0007_audit_events.sql?raw';
import migration0008 from '../../../packages/core/migrations/0008_donations.sql?raw';
import migration0009 from '../../../packages/core/migrations/0009_connect_sessions.sql?raw';
import migration0012 from '../../../packages/core/migrations/0012_audit_credential_rotated.sql?raw';
import migration0017 from '../../../packages/core/migrations/0017_audit_suspension.sql?raw';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import migration0028 from '../../../packages/core/migrations/0028_account_deletion.sql?raw';
import { encodeBase64url } from '../src/base64url';
import { consentContentSecurityPolicy, formActionSource } from '../src/consent';
import { signValue } from '../src/state';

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

/** A second signer the JWKS stub never publishes, for the signature refusal. */
const otherKeyPair = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)) as CryptoKeyPair;

/** Matches `GOOGLE_CLIENT_SECRET` in `vitest.config.ts`. */
const STATE_SECRET = 'test-client-secret';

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

function callbackWith(params: Record<string, string>): string {
  return `https://auth.syn-forge.com/auth/google/callback?${new URLSearchParams(params).toString()}`;
}

function callbackUrl(code: string, state: string): string {
  return callbackWith({ code, state });
}

async function googleIdToken(input: {
  nonce: string;
  audience?: string;
  subject?: string;
  email?: string;
  issuer?: string;
  expiresAt?: number;
  key?: CryptoKey;
  header?: Record<string, unknown>;
  signature?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64url(
    new TextEncoder().encode(JSON.stringify(input.header ?? { alg: 'RS256', kid: 'test-key', typ: 'JWT' })),
  );
  const claims = encodeBase64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: input.issuer ?? 'https://accounts.google.com',
        aud: input.audience ?? CLIENT_ID,
        sub: input.subject ?? 'google-subject',
        email: input.email ?? 'reader@example.com',
        email_verified: true,
        iat: now,
        exp: input.expiresAt ?? now + 3600,
        nonce: input.nonce,
      }),
    ),
  );
  if (input.signature !== undefined) return `${header}.${claims}.${input.signature}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    input.key ?? keyPair.privateKey,
    new TextEncoder().encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${encodeBase64url(new Uint8Array(signature))}`;
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

/** Google's two endpoints, stubbed; any other fetch is a test bug. */
async function stubGoogle(input: {
  nonce: string;
  audience?: string;
  issuer?: string;
  expiresAt?: number;
  key?: CryptoKey;
  header?: Record<string, unknown>;
  signature?: string;
}): Promise<void> {
  const idToken = await googleIdToken(input);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
      if (url === MAILJET_SEND_URL) {
        const body = JSON.parse(String(init?.body)) as { Messages: (typeof mailjetMessages)[number][] };
        mailjetMessages.push(...body.Messages);
        return new Response(MAILJET_SUCCESS);
      }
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

interface SignIn {
  clientId: string;
  nonce: string;
  state: string;
}

/** Start a flow and return what `/authorize` handed to Google. */
async function beginSignIn(): Promise<SignIn> {
  const clientId = await registerClient();
  const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
  expect(authorize.status).toBe(302);
  const { nonce, state } = startOfFlow(authorize.headers.get('location'));
  return { clientId, nonce, state };
}

function secondsFromNow(offset: number): number {
  return Math.floor(Date.now() / 1000) + offset;
}

/** A state value this Worker's key and purpose would accept. */
function signedState(
  clientId: string,
  overrides: { nonce?: string; exp?: number; secret?: string } = {},
): Promise<string> {
  return signValue(overrides.secret ?? STATE_SECRET, 'state', {
    url: authorizeUrl(clientId),
    nonce: overrides.nonce ?? 'test-nonce',
    exp: overrides.exp ?? secondsFromNow(600),
  });
}

/**
 * A consent value this Worker's key and purpose would accept. `nonce` is only
 * set when the purpose itself must be the thing that refuses the value.
 */
async function signedConsent(
  clientId: string,
  overrides: { accountId?: number; exp?: number; secret?: string; nonce?: string; record?: boolean } = {},
): Promise<string> {
  const id = encodeBase64url(crypto.getRandomValues(new Uint8Array(24)));
  // The one-use record the consent page would have stored; a test can leave it out to forge a value without one.
  if (overrides.record !== false) await env.OAUTH_KV.put(`consent:${id}`, '1', { expirationTtl: 600 });
  return signValue(overrides.secret ?? STATE_SECRET, 'consent', {
    id,
    url: authorizeUrl(clientId),
    accountId: overrides.accountId ?? 1,
    email: 'reader@example.com',
    exp: overrides.exp ?? secondsFromNow(600),
    ...(overrides.nonce === undefined ? {} : { nonce: overrides.nonce }),
  });
}

/**
 * Flip the first character of the signature. The final base64url character of
 * a 32-byte HMAC carries only four significant bits, so flipping it can be a
 * no-op; the first character changes six bits and always changes the bytes.
 */
function tamperSignature(value: string): string {
  const dot = value.lastIndexOf('.');
  const signature = value.slice(dot + 1);
  const first = signature[0] === 'A' ? 'B' : 'A';
  return `${value.slice(0, dot + 1)}${first}${signature.slice(1)}`;
}

function postConsent(pending: string | null, decision = 'approve'): Promise<Response> {
  const body = new URLSearchParams();
  if (pending !== null) body.set('pending', pending);
  body.set('decision', decision);
  return SELF.fetch('https://auth.syn-forge.com/authorize/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
}

/** A refusal: the expected message, and no account row was written. */
async function expectRefused(response: Response, message: RegExp): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.text()).toMatch(message);
  await expect(accountCount()).resolves.toBe(0);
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
    // Grants and consent records from an earlier case would make the counts below meaningless.
    for (const { name } of (await env.OAUTH_KV.list()).keys) await env.OAUTH_KV.delete(name);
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

    const response = await SELF.fetch(callbackUrl('test-code', tamperSignature(state)));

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

  it('case 6b: the first sign-in sends the welcome before any key exists, and a second sends nothing (issue #249)', async () => {
    const { account } = await completeFlow();

    expect(mailjetMessages).toHaveLength(1);
    expect(mailjetMessages[0]?.To).toEqual([{ Email: 'reader@example.com' }]);
    expect(mailjetMessages[0]?.Subject).toBe('Welcome to Eisora');
    for (const part of [mailjetMessages[0]?.TextPart, mailjetMessages[0]?.HTMLPart]) {
      expect(part).toContain('https://zotero-mcp.syn-forge.com/mcp');
      expect(part).toContain(`${RETENTION_DAYS} days`);
    }
    const key = await db.prepare('SELECT COUNT(*) AS count FROM zotero_credentials').first<{ count: number }>();
    expect(key?.count).toBe(0);
    expect(await welcomeRows()).toEqual([
      {
        tenant_id: `account:${account.id}`,
        template: 'welcome',
        idempotency_key: `welcome:${account.id}`,
        status: 'sent',
      },
    ]);

    await completeFlow();
    expect(mailjetMessages).toHaveLength(1);
    expect(await welcomeRows()).toHaveLength(1);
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

  it('case 9: an id_token signed by a key the JWKS does not publish is refused', async () => {
    const { nonce, state } = await beginSignIn();
    await stubGoogle({ nonce, key: otherKeyPair.privateKey });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /signature does not verify/i);
  });

  it('case 10: an id_token from another issuer is refused', async () => {
    const { nonce, state } = await beginSignIn();
    await stubGoogle({ nonce, issuer: 'https://accounts.example.test' });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /not issued by Google/i);
  });

  it('case 11: an id_token carrying another flow’s nonce is refused', async () => {
    const { nonce, state } = await beginSignIn();
    await stubGoogle({ nonce: `not-${nonce}` });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /does not match this sign-in/i);
  });

  it('case 12: an expired id_token is refused', async () => {
    const { nonce, state } = await beginSignIn();
    await stubGoogle({ nonce, expiresAt: secondsFromNow(-1) });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /has expired/i);
  });

  it('case 13: an expired state is refused', async () => {
    const clientId = await registerClient();
    const state = await signedState(clientId, { exp: secondsFromNow(-1) });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /could not be verified/i);
  });

  it('case 14: a consent value is refused when used as state', async () => {
    const clientId = await registerClient();
    const nonce = 'test-nonce';
    await stubGoogle({ nonce });

    await expectRefused(
      await SELF.fetch(callbackUrl('test-code', await signedConsent(clientId, { nonce }))),
      /could not be verified/i,
    );
  });

  it('case 15: a denied consent redirects with access_denied and issues no code', async () => {
    const clientId = await registerClient();
    const response = await postConsent(await signedConsent(clientId), 'deny');

    expect(response.status).toBe(302);
    const redirect = new URL(response.headers.get('location') ?? '');
    expect(redirect.origin).toBe('https://client.example');
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(redirect.searchParams.get('code')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('case 16: a callback without a state is refused', async () => {
    await expectRefused(await SELF.fetch(callbackWith({ code: 'test-code' })), /carried no state/i);
  });

  it('case 17: a callback carrying Google’s error redirects with access_denied', async () => {
    const { state } = await beginSignIn();
    const response = await SELF.fetch(callbackWith({ error: 'access_denied', state }), {
      redirect: 'manual',
    });

    expect(response.status).toBe(302);
    const redirect = new URL(response.headers.get('location') ?? '');
    expect(redirect.origin).toBe('https://client.example');
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(redirect.searchParams.get('code')).toBeNull();
    await expect(accountCount()).resolves.toBe(0);
  });

  it('case 18: a state signed with another secret is refused', async () => {
    const clientId = await registerClient();
    const state = await signedState(clientId, { secret: 'another-secret' });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /could not be verified/i);
  });

  it('case 19: a consent POST without a pending value is refused', async () => {
    await expectRefused(await postConsent(null), /form is incomplete/i);
  });

  it('case 20: a tampered pending value is refused', async () => {
    const clientId = await registerClient();

    await expectRefused(
      await postConsent(tamperSignature(await signedConsent(clientId))),
      /expired or could not be verified/i,
    );
  });

  it('case 21: a state value is refused when used as pending', async () => {
    const clientId = await registerClient();

    await expectRefused(await postConsent(await signedState(clientId)), /expired or could not be verified/i);
  });

  it('case 22: an id_token with an alg:none header is refused', async () => {
    const { nonce, state } = await beginSignIn();
    await stubGoogle({ nonce, header: { alg: 'none', kid: 'test-key', typ: 'JWT' } });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /not signed with RS256/i);
  });

  it('case 23: a non-base64 signature is refused, not a 500', async () => {
    const { nonce, state } = await beginSignIn();
    await stubGoogle({ nonce, signature: '***' });

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /signature is malformed/i);
  });

  /** Authorize, sign in through the Google stub, and stop at the consent page the browser would be showing. */
  async function openConsentPage(): Promise<{ page: Response; pending: string }> {
    const clientId = await registerClient();
    const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
    const { nonce, state } = startOfFlow(authorize.headers.get('location'));
    await stubGoogle({ nonce });
    const page = await SELF.fetch(callbackUrl('test-code', state));
    expect(page.status).toBe(200);
    const pending = extractPending(await page.clone().text());
    expect(pending).not.toBeNull();
    return { page, pending: pending ?? '' };
  }

  async function grantCount(): Promise<number> {
    return (await env.OAUTH_KV.list({ prefix: 'grant:' })).keys.length;
  }

  it('case 25: the consent page lets its form go to us and to the client redirect, and nowhere else', async () => {
    const { page } = await openConsentPage();
    const policy = page.headers.get('content-security-policy') ?? '';

    // Chromium applies form-action to the 302 after the POST, so 'self' alone strands the person on this page.
    expect(policy).toContain("form-action 'self' https://client.example;");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain('*');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('cache-control')).toBe('no-store');
  });

  it('case 26: the destination is the redirect origin for http(s), the scheme for a native app, and never a dangerous one', () => {
    expect(formActionSource('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('https://chatgpt.com');
    expect(formActionSource('http://127.0.0.1:53124/callback')).toBe('http://127.0.0.1:53124');
    expect(formActionSource('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe('cursor:');
    for (const refused of [
      'javascript:alert(1)',
      'data:text/html,x',
      'blob:https://a/b',
      'file:///etc/passwd',
      'not a url',
      '',
    ]) {
      expect(formActionSource(refused), refused).toBeNull();
    }
    expect(consentContentSecurityPolicy('javascript:alert(1)')).toContain("form-action 'self';");
    expect(consentContentSecurityPolicy('https://chatgpt.com/cb')).toContain("form-action 'self' https://chatgpt.com;");
  });

  it('case 27: one consent value is good for one decision, so a second Allow issues nothing', async () => {
    const { pending } = await openConsentPage();

    const first = await postConsent(pending);
    expect(first.status).toBe(302);
    expect(new URL(first.headers.get('location') ?? '').searchParams.get('code')).toBeTruthy();
    await expect(grantCount()).resolves.toBe(1);

    for (let click = 0; click < 5; click++) {
      const again = await postConsent(pending);
      expect(again.status).toBe(400);
      expect(await again.text()).toMatch(/already used or has expired/i);
    }
    await expect(grantCount()).resolves.toBe(1);
  });

  it('case 28: a decision, either way, uses the value up', async () => {
    const { pending } = await openConsentPage();
    expect((await postConsent(pending, 'deny')).status).toBe(302);

    const approve = await postConsent(pending);
    expect(approve.status).toBe(400);
    await expect(grantCount()).resolves.toBe(0);
  });

  it('case 29: a value signed with the right key but never issued by the consent page is refused', async () => {
    const clientId = await registerClient();
    const response = await postConsent(await signedConsent(clientId, { record: false }));

    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/already used or has expired/i);
    await expect(grantCount()).resolves.toBe(0);
  });

  it('case 30: a pending-deletion account is refused at the Google callback and at consent with access_denied', async () => {
    const first = await completeFlow();
    const now = Date.now();
    await db
      .prepare('UPDATE accounts SET deletion_requested_at = ?, deletion_scheduled_for = ? WHERE id = ?')
      .bind(now, now + 7 * 24 * 60 * 60 * 1000, first.account.id)
      .run();

    // The Google callback refuses before consent: redirect back to the client with access_denied.
    const clientId = await registerClient();
    const authorize = await SELF.fetch(authorizeUrl(clientId), { redirect: 'manual' });
    const { nonce, state } = startOfFlow(authorize.headers.get('location'));
    await stubGoogle({ nonce });
    const callback = await SELF.fetch(callbackUrl('test-code', state), { redirect: 'manual' });
    expect(callback.status).toBe(302);
    const refused = new URL(callback.headers.get('location') ?? '');
    expect(refused.origin).toBe('https://client.example');
    expect(refused.searchParams.get('error')).toBe('access_denied');
    expect(refused.searchParams.get('error_description')).toMatch(/scheduled for deletion/i);

    // A consent value for the same pending account is refused at completion too, and issues no second grant.
    const pending = await signedConsent(clientId, { accountId: first.account.id });
    const consent = await postConsent(pending, 'approve');
    expect(consent.status).toBe(302);
    const consentRefused = new URL(consent.headers.get('location') ?? '');
    expect(consentRefused.searchParams.get('error')).toBe('access_denied');
    expect(consentRefused.searchParams.get('error_description')).toMatch(/scheduled for deletion/i);
    await expect(grantCount()).resolves.toBe(1);
  });

  it('case 24: an unreachable token endpoint is refused, not a 500', async () => {
    const { state } = await beginSignIn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      }),
    );

    await expectRefused(await SELF.fetch(callbackUrl('test-code', state)), /could not be reached/i);
  });
});
