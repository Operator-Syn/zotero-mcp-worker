import { env, SELF } from 'cloudflare:test';
import { decryptKey, type MasterKeyring } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0004 from '../../../packages/core/migrations/0004_accounts.sql?raw';
import { encodeBase64url } from '../src/base64url';
import { signValue } from '../src/state';

/**
 * The Connect surface in workerd. Google and Zotero are stubbed in one `fetch`
 * router; every assertion about a key is also an assertion that no response
 * carried it.
 */

const ISSUER = 'https://auth.syn-forge.com';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const STATE_SECRET = 'test-client-secret';
const USER_ID = 12345;
const GROUP_ID = 98765;
/** 24 alphanumeric characters, like a Zotero key, and unique enough to grep for. */
const ZOTERO_KEY = 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W';

const db = env.DB;

const keyPair = (await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
const signingJwk = { ...publicJwk, kid: 'test-key' };

interface ZoteroStub {
  keyStatus: number;
  access: Record<string, unknown>;
  groups: Record<string, unknown>[];
}

let zotero: ZoteroStub;
let nonceForToken = '';

function defaultZotero(): ZoteroStub {
  return {
    keyStatus: 200,
    access: {
      user: { library: true, write: false, files: true, notes: true },
      groups: { all: { library: true, write: false } },
    },
    groups: [{ id: GROUP_ID, data: { name: 'Shared Lab' } }],
  };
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

async function tenantCount(accountId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?')
    .bind(accountId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function credentialCount(accountId: number): Promise<number> {
  const row = await db
    .prepare(
      'SELECT COUNT(*) AS count FROM zotero_credentials c JOIN tenants t ON t.id = c.tenant_id WHERE t.account_id = ?',
    )
    .bind(accountId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

function masterKeyring(): MasterKeyring {
  const parsed = JSON.parse(env.ZOTERO_KEYRING) as Record<string, string>;
  const keyring: Record<number, Uint8Array> = {};
  for (const [version, secret] of Object.entries(parsed)) {
    keyring[Number(version)] = Uint8Array.from(atob(secret), (character) => character.charCodeAt(0));
  }
  return keyring;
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

/**
 * One router for Google and Zotero. The Zotero response is read from the
 * mutable `zotero` stub, so a test changes the answer between two requests.
 */
function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;

      if (url === 'https://oauth2.googleapis.com/token') {
        expect(nonceForToken).not.toBe('');
        const idToken = await googleIdToken(nonceForToken);
        return jsonResponse({ access_token: 'test-access', token_type: 'Bearer', id_token: idToken });
      }
      if (url === 'https://www.googleapis.com/oauth2/v3/certs') return jsonResponse({ keys: [signingJwk] });

      const headers = new Headers(init?.headers);
      if (headers.get('authorization') !== `Bearer ${ZOTERO_KEY}`) {
        return new Response(JSON.stringify({ error: 'Invalid key' }), { status: 403 });
      }
      expect(headers.get('zotero-api-version')).toBe('3');

      if (url === 'https://api.zotero.org/keys/current') {
        if (zotero.keyStatus !== 200) {
          return new Response(JSON.stringify({ error: 'Invalid key' }), { status: zotero.keyStatus });
        }
        return jsonResponse({ userID: USER_ID, username: 'Reader', access: zotero.access });
      }
      if (url === `https://api.zotero.org/users/${USER_ID}/groups?limit=100`) {
        return jsonResponse(zotero.groups);
      }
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

async function signIn(): Promise<{ cookie: string; accountId: number }> {
  const start = await SELF.fetch(`${ISSUER}/connect/signin`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  const location = new URL(start.headers.get('location') ?? '');
  expect(location.origin).toBe('https://accounts.google.com');

  const state = location.searchParams.get('state');
  const nonce = location.searchParams.get('nonce');
  expect(state).toBeTruthy();
  expect(nonce).toBeTruthy();
  nonceForToken = nonce ?? '';

  const callback = await SELF.fetch(callbackUrl(state ?? ''), { redirect: 'manual' });
  expect(callback.status).toBe(302);

  const setCookie = callback.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/Secure/i);
  expect(setCookie).toMatch(/SameSite=Lax/i);
  expect(setCookie).toMatch(/Path=\/connect/i);
  expect(setCookie).toMatch(/Max-Age=1800/i);

  const cookie = (setCookie ?? '').split(';')[0] ?? '';
  expect(cookie.startsWith('connect_session=')).toBe(true);

  const account = await db.prepare('SELECT id FROM accounts ORDER BY id DESC LIMIT 1').first<{ id: number }>();
  expect(account).not.toBeNull();

  return { cookie, accountId: account?.id ?? 0 };
}

function postKey(cookie: string | null, key: string): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie !== null) headers.cookie = cookie;
  return SELF.fetch(`${ISSUER}/connect/key`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ key }),
  });
}

function getState(cookie: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  return SELF.fetch(`${ISSUER}/connect/state`, { headers });
}

function disconnect(cookie: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  return SELF.fetch(`${ISSUER}/connect/disconnect`, { method: 'POST', headers });
}

function expectNoKeyMaterial(body: string): void {
  expect(body).not.toContain(ZOTERO_KEY);
  for (let index = 0; index <= ZOTERO_KEY.length - 4; index += 1) {
    expect(body).not.toContain(ZOTERO_KEY.slice(index, index + 4));
  }
}

beforeEach(async () => {
  await resetSchema();
  zotero = defaultZotero();
  nonceForToken = '';
  vi.unstubAllGlobals();
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('connect surface', () => {
  it('redirects GET /connect to sign-in when there is no cookie', async () => {
    const response = await SELF.fetch(`${ISSUER}/connect`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('location') ?? '', ISSUER).pathname).toBe('/connect/signin');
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

  it('accepts the cookie a valid sign-in sets', async () => {
    const { cookie } = await signIn();
    const response = await SELF.fetch(`${ISSUER}/connect`, { headers: { cookie }, redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ signedIn: true });
  });

  it('treats a cookie altered in one byte as absent', async () => {
    const { cookie } = await signIn();
    const value = cookie.slice('connect_session='.length);
    const altered = `connect_session=${tamperSignature(value)}`;

    const response = await SELF.fetch(`${ISSUER}/connect`, { headers: { cookie: altered }, redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('location') ?? '', ISSUER).pathname).toBe('/connect/signin');
  });

  it('stores a valid key encrypted and never returns it', async () => {
    const { cookie, accountId } = await signIn();

    const response = await postKey(cookie, ZOTERO_KEY);
    expect(response.status).toBe(200);
    const body = await response.text();
    expectNoKeyMaterial(body);

    const row = await db
      .prepare(
        `SELECT c.tenant_id, c.ciphertext, c.iv, c.key_version
         FROM zotero_credentials c JOIN tenants t ON t.id = c.tenant_id
         WHERE t.account_id = ?`,
      )
      .bind(accountId)
      .first<{ tenant_id: string; ciphertext: string; iv: string; key_version: number }>();
    expect(row).not.toBeNull();
    if (row === null) return;

    const decrypted = await decryptKey({
      ciphertext: row.ciphertext,
      iv: row.iv,
      tenantId: row.tenant_id,
      keyVersion: row.key_version,
      masterKeys: masterKeyring(),
    });
    expect(decrypted).toEqual({ ok: true, plaintext: ZOTERO_KEY });
    expect(JSON.parse(body)).toMatchObject({ connected: true, permissions: { user: { library: true } } });
  });

  it('answers 422 when Zotero rejects the key and stores nothing', async () => {
    const { cookie, accountId } = await signIn();
    zotero.keyStatus = 401;

    const response = await postKey(cookie, ZOTERO_KEY);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'Zotero did not accept that key.' });
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('refuses a key with no personal-library access at intake', async () => {
    const { cookie, accountId } = await signIn();
    zotero.access = {
      user: { library: false, write: false, files: false, notes: false },
      groups: { all: { library: true, write: false } },
    };

    const response = await postKey(cookie, ZOTERO_KEY);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'That key has no access to your personal library.' });
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('reports the permissions and libraries without key material', async () => {
    const { cookie } = await signIn();
    expect((await postKey(cookie, ZOTERO_KEY)).status).toBe(200);

    const response = await getState(cookie);
    expect(response.status).toBe(200);
    const body = await response.text();
    expectNoKeyMaterial(body);

    const state = JSON.parse(body) as {
      connected: boolean;
      permissions: { user: { library: boolean; write: boolean }; groups: Record<string, unknown> };
      libraries: { type: string; id: string; name: string; permissions: { library: boolean } }[];
    };
    expect(state.connected).toBe(true);
    expect(state.permissions.user).toMatchObject({ library: true, write: false });
    expect(state.permissions.groups.all).toMatchObject({ library: true });
    expect(state.libraries).toEqual([
      {
        type: 'user',
        id: String(USER_ID),
        name: 'Reader',
        permissions: { library: true, write: false, files: true, notes: true },
      },
      {
        type: 'group',
        id: String(GROUP_ID),
        name: 'Shared Lab',
        permissions: { library: true, write: false },
      },
    ]);
  });

  it('removes the credential on disconnect and stays 200 when called twice', async () => {
    const { cookie, accountId } = await signIn();
    expect((await postKey(cookie, ZOTERO_KEY)).status).toBe(200);
    await expect(credentialCount(accountId)).resolves.toBe(1);

    const first = await disconnect(cookie);
    expect(first.status).toBe(200);
    expect(first.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    await expect(credentialCount(accountId)).resolves.toBe(0);

    const second = await disconnect(cookie);
    expect(second.status).toBe(200);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('answers 401 when POST /connect/key has no session and stores nothing', async () => {
    const response = await postKey(null, ZOTERO_KEY);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Sign in to continue.' });
    await expect(accountCount()).resolves.toBe(0);
    const row = await db.prepare('SELECT COUNT(*) AS count FROM zotero_credentials').first<{ count: number }>();
    expect(row?.count ?? 0).toBe(0);
  });
});
