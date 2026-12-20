import { decryptKey, type MasterKeyring, TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * The Connect key surface in workerd, now in the Worker that holds the keyring.
 *
 * The authorization Worker is stubbed at its RPC surface
 * (`AUTH.validateConnectSession`) exactly as `oauth.test.ts` stubs
 * `validateToken`; Zotero is one `fetch` stub. Every assertion about a key is
 * also an assertion that no response carried it.
 */

const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const LIVE_SESSION = 'live-session-id-0000000000000000';
const USER_ID = 12345;
const GROUP_ID = 98765;
/** 24 alphanumeric characters, like a Zotero key, and unique enough to grep for. */
const ZOTERO_KEY = 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W';

interface ZoteroStub {
  keyStatus: number;
  access: Record<string, unknown>;
  groups: Record<string, unknown>[];
}

let zotero: ZoteroStub;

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

function masterKeyring(): MasterKeyring {
  const parsed = JSON.parse(String(TEST_ENV.ZOTERO_KEYRING)) as Record<string, string>;
  const keyring: Record<number, Uint8Array> = {};
  for (const [version, secret] of Object.entries(parsed)) {
    keyring[Number(version)] = Uint8Array.from(atob(secret), (character) => character.charCodeAt(0));
  }
  return keyring;
}

/** The Service Binding, stubbed at its one method for these routes. */
function envFor(session: { accountId: number } | null, onAsk: (id: string) => void = () => {}): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    AUTH: {
      validateConnectSession: async (id: string) => {
        onAsk(id);
        return session;
      },
    },
  } as unknown as Env;
}

function stubZotero(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url,
      );
      expect(url.hostname).toBe('api.zotero.org');
      expect(url.search).not.toContain(ZOTERO_KEY);

      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${ZOTERO_KEY}`);
      expect(headers.get('zotero-api-version')).toBe('3');

      if (url.pathname === '/keys/current') {
        if (zotero.keyStatus !== 200) {
          return new Response(JSON.stringify({ error: 'Invalid key' }), { status: zotero.keyStatus });
        }
        return Response.json({ userID: USER_ID, username: 'Reader', access: zotero.access });
      }
      if (url.pathname === `/users/${USER_ID}/groups`) return Response.json(zotero.groups);
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
}

function connectRequest(pathname: string, cookie: string | null, method = 'GET'): Request {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = `connect_session=${cookie}`;
  return new Request(new URL(pathname, RESOURCE), { method, headers });
}

function postKey(cookie: string | null, key: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie !== null) headers.cookie = `connect_session=${cookie}`;
  return new Request(new URL('/connect/key', RESOURCE), {
    method: 'POST',
    headers,
    body: JSON.stringify({ key }),
  });
}

async function account(): Promise<number> {
  const created = await new TenantsRepository(db()).createAccount({
    authIssuer: 'https://accounts.google.com',
    authSubject: 'connect-test-subject',
  });
  return created.id;
}

async function tenantCount(accountId: number): Promise<number> {
  const row = await db()
    .prepare('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?')
    .bind(accountId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function credentialCount(accountId: number): Promise<number> {
  const row = await db()
    .prepare(
      'SELECT COUNT(*) AS count FROM zotero_credentials c JOIN tenants t ON t.id = c.tenant_id WHERE t.account_id = ?',
    )
    .bind(accountId)
    .first<{ count: number }>();
  return row?.count ?? 0;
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
  vi.unstubAllGlobals();
  stubZotero();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('connect key surface', () => {
  it('1: stores a valid key encrypted and never returns it', async () => {
    const accountId = await account();

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(200);
    const body = await response.text();
    expectNoKeyMaterial(body);

    const row = await db()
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

  it('2: answers 422 when Zotero rejects the key and stores nothing', async () => {
    const accountId = await account();
    zotero.keyStatus = 401;

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'Zotero did not accept that key.' });
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('3: refuses a key with no personal-library access at intake', async () => {
    const accountId = await account();
    zotero.access = {
      user: { library: false, write: false, files: false, notes: false },
      groups: { all: { library: true, write: false } },
    };

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'That key has no access to your personal library.' });
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('4: an unknown or expired session id is 401 and stores nothing', async () => {
    const accountId = await account();
    const asked: string[] = [];

    const response = await worker.fetch(
      postKey('expired-session-id-000000000000', ZOTERO_KEY),
      envFor(null, (id) => asked.push(id)),
      CTX,
    );
    expect(response.status).toBe(401);
    expect(asked).toEqual(['expired-session-id-000000000000']);
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('5: no cookie is 401 without asking AUTH and stores nothing', async () => {
    const accountId = await account();
    let asked = 0;

    const response = await worker.fetch(
      postKey(null, ZOTERO_KEY),
      envFor({ accountId }, () => {
        asked += 1;
      }),
      CTX,
    );
    expect(response.status).toBe(401);
    expect(asked).toBe(0);
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('6: GET /connect/state reports permissions and libraries, never key material', async () => {
    const accountId = await account();
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX)).status).toBe(200);

    const response = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor({ accountId }), CTX);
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

  it('7: disconnect removes the credential and twice is still 200', async () => {
    const accountId = await account();
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX)).status).toBe(200);
    await expect(credentialCount(accountId)).resolves.toBe(1);

    const first = await worker.fetch(
      connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'),
      envFor({ accountId }),
      CTX,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ connected: false });
    expect(first.headers.get('set-cookie')).toMatch(/^connect_session=;[^;]*/i);
    expect(first.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    expect(first.headers.get('set-cookie')).toMatch(/Domain=syn-forge\.com/i);
    await expect(credentialCount(accountId)).resolves.toBe(0);

    const second = await worker.fetch(
      connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'),
      envFor({ accountId }),
      CTX,
    );
    expect(second.status).toBe(200);
    await expect(credentialCount(accountId)).resolves.toBe(0);
    await expect(tenantCount(accountId)).resolves.toBe(1);
  });
});
