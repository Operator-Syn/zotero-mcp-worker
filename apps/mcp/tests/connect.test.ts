import {
  AdmissionRepository,
  BOOST_DURATION_DAYS,
  BOOST_MULTIPLIER,
  decryptKey,
  FileLinksRepository,
  MAILJET_SEND_URL,
  type MasterKeyring,
  TenantsRepository,
  USAGE_DAILY_CAP,
  USAGE_RENDER_WEIGHT,
  usageReset,
} from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0021 from '../../../packages/core/migrations/0021_email_log.sql?raw';
import { SUSPENDED_DEFAULT_REASON } from '../src/connect';
import worker from '../src/index';
import { db, invoke, resetSchema, runTool, seed, TEST_ENV, tenantA, tenantB } from './helpers/isolation';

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
const DASHBOARD = 'https://dash.eisora.syn-forge.com';

interface ZoteroStub {
  keyStatus: number;
  keyThrows: boolean;
  access: Record<string, unknown>;
  groups: Record<string, unknown>[];
}

let zotero: ZoteroStub;

function defaultZotero(): ZoteroStub {
  return {
    keyStatus: 200,
    keyThrows: false,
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
function envFor(
  session: { accountId: number } | null,
  onAsk: (id: string) => void = () => {},
  overrides: Record<string, unknown> = {},
  onEnd: (id: string) => Promise<void> | void = () => {},
): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    ...overrides,
    AUTH: {
      validateConnectSession: async (id: string) => {
        onAsk(id);
        return session;
      },
      endConnectSession: async (id: string) => {
        await onEnd(id);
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
        if (zotero.keyThrows) throw new TypeError('network connection lost');
        if (zotero.keyStatus === 429) {
          return new Response(JSON.stringify({ error: 'Too many requests' }), {
            status: 429,
            headers: { 'retry-after': '30' },
          });
        }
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

/**
 * A signed-in account, already admitted. The tenant these cases exercise is one
 * the operator let in; the admission cases live in `admission.test.ts` and pass
 * `{ admitted: false }` through the shared fixture instead.
 */
async function account(): Promise<number> {
  const created = await new TenantsRepository(db()).createAccount({
    authIssuer: 'https://accounts.google.com',
    authSubject: 'connect-test-subject',
  });
  await new AdmissionRepository(db()).admit({ tenantId: `acct_${created.id}`, at: Date.now(), by: 'test' });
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

  it('2a: a rate limit is its own answer with its own words, and says when to come back', async () => {
    const accountId = await account();
    zotero.keyStatus = 429;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(await response.json()).toEqual({
      error: 'Zotero is busy right now. Nothing was stored; try again in a minute.',
    });
    await expect(tenantCount(accountId)).resolves.toBe(0);
    await expect(credentialCount(accountId)).resolves.toBe(0);

    // The cause survives the request, and the key never does.
    const logged = errors.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('rate limited by Zotero');
    expect(logged).toContain('retry-after 30');
    expect(logged).not.toContain(ZOTERO_KEY);
    errors.mockRestore();
  });

  it('2b: a network failure is still "did not answer", and now leaves the error behind', async () => {
    const accountId = await account();
    zotero.keyThrows = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Zotero did not answer. Nothing was stored.' });

    const logged = errors.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('network connection lost');
    expect(logged).not.toContain(ZOTERO_KEY);
    errors.mockRestore();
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

describe('disconnect ends the session', () => {
  /** AUTH as it really behaves: ending a session makes the id unknown at once. */
  function envWithLiveSessions(accountId: number, live: Set<string>): Env {
    return {
      ...(TEST_ENV as unknown as Record<string, unknown>),
      AUTH: {
        validateConnectSession: async (id: string) => (live.has(id) ? { accountId } : null),
        endConnectSession: async (id: string) => {
          live.delete(id);
        },
      },
    } as unknown as Env;
  }

  it('ends the session, so the old cookie value is 401 on /connect/state', async () => {
    const accountId = await account();
    const live = new Set([LIVE_SESSION]);
    const env = envWithLiveSessions(accountId, live);
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);
    expect((await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), env, CTX)).status).toBe(200);

    const response = await worker.fetch(connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'), env, CTX);
    expect(response.status).toBe(200);
    await expect(credentialCount(accountId)).resolves.toBe(0);

    const after = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), env, CTX);
    expect(after.status).toBe(401);
  });

  it('stays 200 and clears the cookie when AUTH is down: the disconnect has already happened', async () => {
    const accountId = await account();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX)).status).toBe(200);

    const response = await worker.fetch(
      connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'),
      envFor(
        { accountId },
        () => {},
        {},
        () => {
          throw new Error('service binding unavailable');
        },
      ),
      CTX,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: false });
    expect(response.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    await expect(credentialCount(accountId)).resolves.toBe(0);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe('sign out', () => {
  const OTHER_ORIGIN = 'https://evil.example';

  function signOut(cookie: string | null, headers: Record<string, string> = {}): Request {
    const all: Record<string, string> = { ...headers };
    if (cookie !== null) all.cookie = `connect_session=${cookie}`;
    return new Request(new URL('/connect/signout', RESOURCE), { method: 'POST', headers: all });
  }

  it('asks AUTH to end exactly the session in the cookie, clears the cookie the way AUTH sets it, and keeps the key', async () => {
    const accountId = await account();
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX)).status).toBe(200);
    const ended: string[] = [];

    const response = await worker.fetch(
      signOut(LIVE_SESSION, { origin: DASHBOARD }),
      envFor(
        { accountId },
        () => {},
        {},
        (id) => void ended.push(id),
      ),
      CTX,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ signedOut: true });
    expect(ended).toEqual([LIVE_SESSION]);
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^connect_session=;/);
    expect(cookie).toMatch(/Max-Age=0/i);
    expect(cookie).toMatch(/Domain=syn-forge\.com/i);
    expect(cookie).toMatch(/Path=\//);
    expect(response.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    // Leaving is not disconnecting: the stored key is still there.
    await expect(credentialCount(accountId)).resolves.toBe(1);
  });

  it('is idempotent: no cookie is 200 and asks AUTH nothing; a second sign-out is 200 again', async () => {
    const ended: string[] = [];
    const env = envFor(
      null,
      () => {},
      {},
      (id) => void ended.push(id),
    );

    const bare = await worker.fetch(signOut(null), env, CTX);
    expect(bare.status).toBe(200);
    expect(await bare.json()).toEqual({ signedOut: true });
    expect(bare.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    expect(ended).toEqual([]);

    expect((await worker.fetch(signOut(LIVE_SESSION), env, CTX)).status).toBe(200);
    expect((await worker.fetch(signOut(LIVE_SESSION), env, CTX)).status).toBe(200);
    expect(ended).toEqual([LIVE_SESSION, LIVE_SESSION]);
  });

  it('is 502 and keeps the cookie when the session could not be ended, so the page never claims a sign-out that did not happen', async () => {
    const response = await worker.fetch(
      signOut(LIVE_SESSION, { origin: DASHBOARD }),
      envFor(
        null,
        () => {},
        {},
        () => {
          throw new Error('service binding unavailable');
        },
      ),
      CTX,
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Could not sign you out. You are still signed in; try again.' });
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a foreign origin before touching the session, and only answers POST', async () => {
    const ended: string[] = [];
    const env = envFor(
      null,
      () => {},
      {},
      (id) => void ended.push(id),
    );

    const foreign = await worker.fetch(signOut(LIVE_SESSION, { origin: OTHER_ORIGIN }), env, CTX);
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    expect(ended).toEqual([]);

    const wrongMethod = await worker.fetch(connectRequest('/connect/signout', LIVE_SESSION, 'GET'), env, CTX);
    expect(wrongMethod.status).toBe(405);
    expect(ended).toEqual([]);
  });
});

describe('connect CORS: the dashboard origin only', () => {
  function withOrigin(request: Request, origin: string): Request {
    const headers = new Headers(request.headers);
    headers.set('origin', origin);
    return new Request(request, { headers });
  }

  it('8: a key posted from the dashboard is stored, and the answer carries the dashboard’s CORS headers', async () => {
    const accountId = await account();

    const response = await worker.fetch(
      withOrigin(postKey(LIVE_SESSION, ZOTERO_KEY), DASHBOARD),
      envFor({ accountId }),
      CTX,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('vary')).toMatch(/Origin/);
    expectNoKeyMaterial(`${[...response.headers].join('\n')}\n${await response.text()}`);
    await expect(credentialCount(accountId)).resolves.toBe(1);
  });

  it('9: the state route answers the dashboard, and a refusal still carries the CORS headers a browser needs to read it', async () => {
    const allowed = await worker.fetch(
      withOrigin(connectRequest('/connect/state', LIVE_SESSION), DASHBOARD),
      envFor({ accountId: await account() }),
      CTX,
    );
    expect(allowed.headers.get('access-control-allow-origin')).toBe(DASHBOARD);

    const signedOut = await worker.fetch(
      withOrigin(connectRequest('/connect/state', null), DASHBOARD),
      envFor(null),
      CTX,
    );
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
    expect(await signedOut.json()).toEqual({ error: 'Sign in to continue.' });
  });

  it('10: any other origin is refused with no CORS headers, before the session is read, and stores nothing', async () => {
    const accountId = await account();
    const asked: string[] = [];

    for (const origin of [
      'https://evil.example',
      'https://dash.eisora.syn-forge.com.evil.example',
      'null',
      'http://127.0.0.1:3101',
    ]) {
      const response = await worker.fetch(
        withOrigin(postKey(LIVE_SESSION, ZOTERO_KEY), origin),
        envFor({ accountId }, (id) => asked.push(id)),
        CTX,
      );
      expect(response.status, origin).toBe(403);
      expect(response.headers.get('access-control-allow-origin'), origin).toBeNull();
      expect(response.headers.get('access-control-allow-credentials'), origin).toBeNull();
    }
    expect(asked).toEqual([]);
    await expect(credentialCount(accountId)).resolves.toBe(0);
  });

  it('11: a preflight from the dashboard is answered with its methods and headers; from anyone else it is refused', async () => {
    for (const [path, method] of [
      ['/connect/key', 'POST'],
      ['/connect/state', 'GET'],
      ['/connect/usage', 'GET'],
      ['/connect/payments', 'GET'],
      ['/connect/disconnect', 'POST'],
      ['/connect/signout', 'POST'],
    ] as const) {
      const response = await worker.fetch(
        new Request(new URL(path, RESOURCE), {
          method: 'OPTIONS',
          headers: { origin: DASHBOARD, 'access-control-request-method': method },
        }),
        envFor(null),
        CTX,
      );
      expect(response.status, path).toBe(204);
      expect(response.headers.get('access-control-allow-origin'), path).toBe(DASHBOARD);
      expect(response.headers.get('access-control-allow-credentials'), path).toBe('true');
      expect(response.headers.get('access-control-allow-methods'), path).toBe(`${method}, OPTIONS`);
      expect(response.headers.get('access-control-allow-headers'), path).toMatch(/Content-Type/i);
    }

    const foreign = await worker.fetch(
      new Request(new URL('/connect/key', RESOURCE), {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
      }),
      envFor(null),
      CTX,
    );
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('11b: the receipt route answers the same preflight, and only to the dashboard (#209)', async () => {
    // The receipt path is matched by a pattern rather than by a key of
    // `ROUTE_METHODS`, so its preflight is the case that used to land in
    // `handlePayment` and answer `405`.
    const preflight = await worker.fetch(
      new Request(new URL('/connect/payments/INV2-TEST-1', RESOURCE), {
        method: 'OPTIONS',
        headers: { origin: DASHBOARD, 'access-control-request-method': 'GET' },
      }),
      envFor(null),
      CTX,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
    expect(preflight.headers.get('access-control-allow-headers')).toMatch(/Content-Type/i);
    // A preflight is answered before the session is read, so no cookie was needed.
    expect(preflight.headers.get('vary')).toContain('Origin');

    const foreign = await worker.fetch(
      new Request(new URL('/connect/payments/INV2-TEST-1', RESOURCE), {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
      }),
      envFor(null),
      CTX,
    );
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    expect(foreign.headers.get('access-control-allow-credentials')).toBeNull();
    expect(foreign.headers.get('access-control-allow-methods')).toBeNull();

    // The dispatch itself is unchanged: `OPTIONS` reached the handler before the
    // fix only because no preflight answered it, and a foreign path is still 404.
    const notReceipt = await worker.fetch(
      new Request(new URL('/connect/payments/a/b', RESOURCE), {
        method: 'OPTIONS',
        headers: { origin: DASHBOARD, 'access-control-request-method': 'GET' },
      }),
      envFor(null),
      CTX,
    );
    expect(notReceipt.status).toBe(404);
  });

  it('12: a request with no Origin gets no CORS headers, and never a wildcard', async () => {
    const response = await worker.fetch(
      connectRequest('/connect/state', LIVE_SESSION),
      envFor({ accountId: await account() }),
      CTX,
    );
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('13: the dashboard origin buys nothing on the MCP resource path', async () => {
    const response = await worker.fetch(
      new Request(new URL('/mcp', RESOURCE), {
        method: 'POST',
        headers: { origin: DASHBOARD, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
      envFor(null),
      CTX,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('14: a local deployment trusts the local dashboard and not the production one', async () => {
    const local = { AUTH_ISSUER: 'http://127.0.0.1:8788' };
    const localOrigin = 'http://127.0.0.1:3101';

    const allowed = await worker.fetch(
      withOrigin(connectRequest('/connect/state', null), localOrigin),
      envFor(null, () => {}, local),
      CTX,
    );
    expect(allowed.headers.get('access-control-allow-origin')).toBe(localOrigin);

    const production = await worker.fetch(
      withOrigin(connectRequest('/connect/state', null), DASHBOARD),
      envFor(null, () => {}, local),
      CTX,
    );
    expect(production.status).toBe(403);
    expect(production.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('the write-scope warning', () => {
  const OTHER_GROUP_ID = 24680;

  function readWritePermissions(body: string): {
    canWrite: boolean;
    warning?: { code: string; scope: string; count: number };
  } {
    const parsed = JSON.parse(body) as {
      permissions: { canWrite: boolean; warning?: { code: string; scope: string; count: number } };
    };
    return parsed.permissions;
  }

  it('15: a key that can write on the personal library says so, and names that scope', async () => {
    const accountId = await account();
    zotero.access = {
      user: { library: true, write: true, files: false, notes: false },
      groups: { all: { library: true, write: false } },
    };

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(200);
    const permissions = readWritePermissions(await response.text());

    expect(permissions.canWrite).toBe(true);
    expect(permissions.warning).toEqual({ code: 'write_scope', scope: 'user', count: 1 });
  });

  it('16: a read-only key carries canWrite false and no warning at all', async () => {
    const accountId = await account();

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(200);
    const permissions = readWritePermissions(await response.text());

    expect(permissions.canWrite).toBe(false);
    expect(Object.hasOwn(permissions, 'warning')).toBe(false);
  });

  it('17: a key read-only on the user but writable on one group names the groups scope and counts only writable groups', async () => {
    const accountId = await account();
    zotero.access = {
      user: { library: true, write: false, files: false, notes: false },
      groups: {
        [GROUP_ID]: { library: true, write: true },
        [OTHER_GROUP_ID]: { library: true, write: false },
      },
    };

    const response = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    expect(response.status).toBe(200);
    const permissions = readWritePermissions(await response.text());

    expect(permissions.canWrite).toBe(true);
    expect(permissions.warning).toEqual({ code: 'write_scope', scope: 'groups', count: 1 });
  });

  it('18: /connect/state repeats the accepted permissions on a fresh request, even when Zotero now reports different grants', async () => {
    const accountId = await account();

    const accepted = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    const acceptedBody = JSON.parse(await accepted.text()) as { permissions: unknown };
    const acceptedPermissions = acceptedBody.permissions;

    // A re-fetch would answer with these, and the warning would change or vanish.
    zotero.access = {
      user: { library: true, write: true, files: true, notes: true },
      groups: { all: { library: true, write: true } },
    };

    const state = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(state.status).toBe(200);
    const stateBody = JSON.parse(await state.text()) as { permissions: unknown };
    expect(stateBody.permissions).toEqual(acceptedPermissions);
  });

  it('19: neither response carries the key, its ciphertext or its IV', async () => {
    const accountId = await account();

    const accepted = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX);
    const acceptedBody = await accepted.text();
    expectNoKeyMaterial(acceptedBody);

    const row = await db()
      .prepare(
        `SELECT c.ciphertext, c.iv
         FROM zotero_credentials c JOIN tenants t ON t.id = c.tenant_id
         WHERE t.account_id = ?`,
      )
      .bind(accountId)
      .first<{ ciphertext: string; iv: string }>();
    expect(row).not.toBeNull();
    if (row === null) return;

    expect(acceptedBody).not.toContain(row.ciphertext);
    expect(acceptedBody).not.toContain(row.iv);

    const state = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor({ accountId }), CTX);
    const stateBody = await state.text();
    expectNoKeyMaterial(stateBody);
    expect(stateBody).not.toContain(row.ciphertext);
    expect(stateBody).not.toContain(row.iv);
  });
});

describe('GET /connect/usage', () => {
  async function tenantFor(accountId: number): Promise<string> {
    const tenant = await new TenantsRepository(db()).createTenant({ id: `acct_${accountId}`, accountId });
    return tenant.id;
  }

  async function usageRows(tenantId: string): Promise<{ day: string; weight: number }[]> {
    const result = await db()
      .prepare('SELECT day, weight FROM usage_daily WHERE tenant_id = ? ORDER BY day')
      .bind(tenantId)
      .all<{ day: string; weight: number }>();
    return result.results;
  }

  async function rateRows(tenantId: string): Promise<unknown[]> {
    const result = await db().prepare('SELECT * FROM usage_rate WHERE tenant_id = ?').bind(tenantId).all();
    return result.results;
  }

  function withOrigin(request: Request, origin: string): Request {
    const headers = new Headers(request.headers);
    headers.set('origin', origin);
    return new Request(request, { headers });
  }

  it('answers the eight-field shape, with reads and pages apart from the total', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);
    const repo = new TenantsRepository(db());
    await repo.incrementUsage(tenantId, 3, new Date(), 'read');
    await repo.incrementUsage(tenantId, USAGE_RENDER_WEIGHT * 2, new Date(), 'render');
    const asked: string[] = [];

    const before = Date.now();
    const response = await worker.fetch(
      connectRequest('/connect/usage', LIVE_SESSION),
      envFor({ accountId }, (id) => asked.push(id)),
      CTX,
    );
    const after = Date.now();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toMatch(/application\/json/);
    expect(asked).toEqual([LIVE_SESSION]);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['boostUntil', 'limit', 'pages', 'pagesRemaining', 'readCalls', 'remaining', 'resetAt', 'used'].sort(),
    );
    const used = 3 + USAGE_RENDER_WEIGHT * 2;
    expect(used).toBe(43);
    expect(body).toEqual({
      limit: USAGE_DAILY_CAP,
      used,
      readCalls: 3,
      pages: 2,
      remaining: USAGE_DAILY_CAP - used,
      pagesRemaining: Math.floor((USAGE_DAILY_CAP - used) / USAGE_RENDER_WEIGHT),
      resetAt: body.resetAt,
      boostUntil: null,
    });
    // The reset is the next day boundary of the clock the route read, not a literal.
    const resetAt = Date.parse(String(body.resetAt));
    expect([usageReset(new Date(before)).getTime(), usageReset(new Date(after)).getTime()]).toContain(resetAt);
  });

  it('counts a partial render weight as no page, and a partial remainder as no page left', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);
    // Leaves a remainder of one render weight minus one: not enough for another page.
    await new TenantsRepository(db()).incrementUsage(
      tenantId,
      USAGE_DAILY_CAP - (USAGE_RENDER_WEIGHT - 1),
      new Date(),
      'read',
    );

    const response = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(await response.json()).toMatchObject({
      remaining: USAGE_RENDER_WEIGHT - 1,
      pagesRemaining: 0,
      pages: 0,
    });
  });

  it('401 with no cookie, without asking AUTH, and 401 for a session AUTH does not know', async () => {
    const asked: string[] = [];
    const noCookie = await worker.fetch(
      connectRequest('/connect/usage', null),
      envFor(null, (id) => asked.push(id)),
      CTX,
    );
    expect(noCookie.status).toBe(401);
    expect(await noCookie.json()).toEqual({ error: 'Sign in to continue.' });
    expect(asked).toEqual([]);

    const unknown = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor(null), CTX);
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'Sign in to continue.' });
  });

  it('403 for a foreign Origin, before the session is read', async () => {
    const accountId = await account();
    await tenantFor(accountId);
    const asked: string[] = [];

    const response = await worker.fetch(
      withOrigin(connectRequest('/connect/usage', LIVE_SESSION), 'https://evil.example'),
      envFor({ accountId }, (id) => asked.push(id)),
      CTX,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(asked).toEqual([]);
  });

  it('echoes the dashboard origin with credentials', async () => {
    const accountId = await account();
    await tenantFor(accountId);

    const response = await worker.fetch(
      withOrigin(connectRequest('/connect/usage', LIVE_SESSION), DASHBOARD),
      envFor({ accountId }),
      CTX,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('vary')).toMatch(/Origin/);
  });

  it('reports a boosted tenant its doubled limit and its own boostUntil', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);
    const boostUntil = await new TenantsRepository(db()).recordBoost(tenantId, new Date());

    const response = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.limit).toBe(USAGE_DAILY_CAP * BOOST_MULTIPLIER);
    expect(body.remaining).toBe(USAGE_DAILY_CAP * BOOST_MULTIPLIER);
    expect(body.pagesRemaining).toBe(Math.floor((USAGE_DAILY_CAP * BOOST_MULTIPLIER) / USAGE_RENDER_WEIGHT));
    expect(body.pagesRemaining).toBe(2 * Math.floor(USAGE_DAILY_CAP / USAGE_RENDER_WEIGHT));
    expect(body.boostUntil).toBe(boostUntil);
  });

  it('never reports a negative remainder when the tenant is over its limit', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);
    await new TenantsRepository(db()).incrementUsage(tenantId, USAGE_DAILY_CAP + 5, new Date(), 'read');

    const response = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(await response.json()).toMatchObject({
      used: USAGE_DAILY_CAP + 5,
      readCalls: USAGE_DAILY_CAP + 5,
      remaining: 0,
      pagesRemaining: 0,
    });
  });

  it('charges nothing: the usage rows and the rate bucket are unchanged after any number of calls', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);
    await new TenantsRepository(db()).incrementUsage(tenantId, 25, new Date(), 'read');
    const rowsBefore = await usageRows(tenantId);
    const rateBefore = await rateRows(tenantId);
    expect(rowsBefore).toHaveLength(1);

    for (let call = 0; call < 3; call += 1) {
      const response = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
      expect(response.status).toBe(200);
    }

    await expect(usageRows(tenantId)).resolves.toEqual(rowsBefore);
    await expect(rateRows(tenantId)).resolves.toEqual(rateBefore);
  });

  it('writes no row for a tenant that has spent nothing', async () => {
    const accountId = await account();
    const tenantId = await tenantFor(accountId);

    const response = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(await response.json()).toMatchObject({
      used: 0,
      readCalls: 0,
      pages: 0,
      remaining: USAGE_DAILY_CAP,
    });
    await expect(usageRows(tenantId)).resolves.toEqual([]);
  });

  it('is GET only, and an account with no tenant gets a plain refusal rather than a made-up zero', async () => {
    const accountId = await account();
    const wrongMethod = await worker.fetch(
      connectRequest('/connect/usage', LIVE_SESSION, 'POST'),
      envFor({ accountId }),
      CTX,
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET');

    const noTenant = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(noTenant.status).toBe(404);
    const body = (await noTenant.json()) as { error?: unknown };
    expect(typeof body.error).toBe('string');
    await expect(tenantCount(accountId)).resolves.toBe(0);
  });
});

describe('a session check that cannot be answered is a 503, not a sign-out (issue #79)', () => {
  /** The authorization Worker's KV and D1 both refused, so its RPC throws; this Worker must not read that as 401. */
  function envWhoseAuthThrows(): Env {
    return {
      ...(TEST_ENV as unknown as Record<string, unknown>),
      AUTH: {
        validateConnectSession: async () => {
          throw new Error('no store could answer');
        },
        endConnectSession: async () => {},
      },
    } as unknown as Env;
  }

  const routes: Array<{ name: string; request: () => Request }> = [
    { name: 'state', request: () => connectRequest('/connect/state', LIVE_SESSION) },
    { name: 'usage', request: () => connectRequest('/connect/usage', LIVE_SESSION) },
    { name: 'key', request: () => postKey(LIVE_SESSION, ZOTERO_KEY) },
    { name: 'disconnect', request: () => connectRequest('/connect/disconnect', LIVE_SESSION, 'POST') },
  ];

  for (const route of routes) {
    it(`/connect/${route.name} answers 503 with Retry-After and leaves the cookie alone`, async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const request = route.request();
      request.headers.set('origin', DASHBOARD);

      const response = await worker.fetch(request, envWhoseAuthThrows(), CTX);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
      expect(await response.json()).toEqual({
        error: 'Your session could not be checked just now. Try again in a few seconds.',
      });
      expect(logged).toHaveBeenCalled();
      logged.mockRestore();
    });
  }

  it('stores nothing and deletes nothing while the check is down', async () => {
    const accountId = await account();
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), envFor({ accountId }), CTX)).status).toBe(200);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await worker.fetch(connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'), envWhoseAuthThrows(), CTX);

    await expect(credentialCount(accountId)).resolves.toBe(1);
    logged.mockRestore();
  });

  it('still answers 401 for a session the authorization Worker really does not know', async () => {
    const response = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor(null), CTX);
    expect(response.status).toBe(401);
  });
});

describe('access tokens for agents that cannot complete OAuth (issue #83)', () => {
  /** The Worker as production runs it: tenancy on, so a bearer that is not an OAuth token takes the tenant path. */
  function tenantsOn(session: { accountId: number } | null): Env {
    return envFor(session, () => {}, { TENANCY_MODE: 'on' });
  }

  const OTHER_SESSION = 'other-session-id-000000000000000';

  async function sha256Hex(value: string): Promise<string> {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
    return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function tokenPost(path: string, body: unknown, cookie: string | null = LIVE_SESSION): Request {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cookie !== null) headers.cookie = `connect_session=${cookie}`;
    return new Request(new URL(path, RESOURCE), { method: 'POST', headers, body: JSON.stringify(body) });
  }

  function mcpCall(token: string, method = 'tools/list', params: unknown = {}): Request {
    return new Request(new URL('/mcp', RESOURCE), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  }

  /** An account with a stored key, and the Worker env that signs `LIVE_SESSION` in as it. */
  async function connectedAccount(
    subject = 'connect-test-subject',
    session = LIVE_SESSION,
  ): Promise<{
    accountId: number;
    tenantId: string;
    env: Env;
    session: string;
  }> {
    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: subject,
    });
    await new AdmissionRepository(db()).admit({ tenantId: `acct_${created.id}`, at: Date.now(), by: 'test' });
    const env = tenantsOn({ accountId: created.id });
    expect((await worker.fetch(postKey(session, ZOTERO_KEY), env, CTX)).status).toBe(200);
    const row = await db()
      .prepare('SELECT id FROM tenants WHERE account_id = ?')
      .bind(created.id)
      .first<{ id: string }>();
    return { accountId: created.id, tenantId: row?.id ?? '', env, session };
  }

  async function create(env: Env, label = 'Claude Desktop', session = LIVE_SESSION): Promise<Response> {
    return worker.fetch(tokenPost('/connect/tokens/create', { label }, session), env, CTX);
  }

  async function lastUsed(token: string): Promise<number | null> {
    const row = await db()
      .prepare('SELECT last_used_at FROM tenant_tokens WHERE token_hash = ?')
      .bind(await sha256Hex(token))
      .first<{ last_used_at: number | null }>();
    return row?.last_used_at ?? null;
  }

  it('makes a token that is shown once, stored only as a hash, and works at /mcp straight away', async () => {
    const { env, tenantId } = await connectedAccount();

    const response = await create(env, '  Claude Desktop  ');
    expect(response.status).toBe(201);
    const made = (await response.json()) as { id: string; label: string; token: string; createdAt: string };
    expect(made.token).toMatch(/^zmcp_[A-Za-z0-9_-]{43}$/);
    expect(made.id).toMatch(/^[0-9a-f]{16}$/);
    expect(made.label).toBe('Claude Desktop');
    expect(response.headers.get('cache-control')).toBe('no-store');

    // Nothing stored can be turned back into the token: one row, whose hash is the SHA-256 and holds no copy.
    const rows = await db().prepare('SELECT * FROM tenant_tokens WHERE tenant_id = ?').bind(tenantId).all();
    expect(rows.results).toHaveLength(1);
    expect(JSON.stringify(rows.results)).not.toContain(made.token);
    expect(rows.results[0]).toMatchObject({
      token_hash: await sha256Hex(made.token),
      id: made.id,
      label: 'Claude Desktop',
    });

    const call = await worker.fetch(mcpCall(made.token), env, CTX);
    expect(call.status).toBe(200);
    expect(JSON.stringify(await call.json())).toContain('zotero_search');
  });

  it('needs a key that is still connected, not only a tenant that once had one', async () => {
    const { env } = await connectedAccount();
    expect((await worker.fetch(connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'), env, CTX)).status).toBe(
      200,
    );

    const response = await create(env);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'Connect a Zotero key first.' });
    const count = await db().prepare('SELECT COUNT(*) AS count FROM tenant_tokens').first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it('lists a person their tokens without the token or its hash, and says whether they can make one', async () => {
    const { env } = await connectedAccount();
    const { token } = (await (await create(env)).json()) as { token: string };

    const response = await worker.fetch(connectRequest('/connect/tokens', LIVE_SESSION), env, CTX);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain(await sha256Hex(token));
    const body = JSON.parse(text) as { connected: boolean; limit: number; tokens: Array<Record<string, unknown>> };
    expect(body.connected).toBe(true);
    expect(body.limit).toBe(5);
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0]).toMatchObject({ label: 'Claude Desktop', lastUsedAt: null });
    expect(Object.keys(body.tokens[0] ?? {}).sort()).toEqual(['createdAt', 'id', 'label', 'lastUsedAt']);
  });

  it('needs a connected key before it makes a token', async () => {
    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: 'no-key-yet',
    });
    const env = tenantsOn({ accountId: created.id });

    const response = await create(env);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'Connect a Zotero key first.' });
    const count = await db().prepare('SELECT COUNT(*) AS count FROM tenant_tokens').first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it('revoking stops the token at once, and only its owner can revoke it', async () => {
    const mine = await connectedAccount('owner');
    const { token, id } = (await (await create(mine.env)).json()) as { token: string; id: string };
    expect((await worker.fetch(mcpCall(token), mine.env, CTX)).status).toBe(200);

    const stranger = await connectedAccount('stranger', OTHER_SESSION);
    const refused = await worker.fetch(tokenPost('/connect/tokens/revoke', { id }, OTHER_SESSION), stranger.env, CTX);
    expect(refused.status).toBe(404);
    expect((await worker.fetch(mcpCall(token), mine.env, CTX)).status).toBe(200);

    const revoked = await worker.fetch(tokenPost('/connect/tokens/revoke', { id }), mine.env, CTX);
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ revoked: true });
    expect((await worker.fetch(mcpCall(token), mine.env, CTX)).status).toBe(401);
    expect((await worker.fetch(tokenPost('/connect/tokens/revoke', { id }), mine.env, CTX)).status).toBe(404);
  });

  it('holds five tokens and refuses the sixth, even when the requests arrive together', async () => {
    const { env } = await connectedAccount();
    const together = await Promise.all(Array.from({ length: 8 }, (_, index) => create(env, `agent ${index}`)));
    expect(together.filter((response) => response.status === 201)).toHaveLength(5);
    expect(together.filter((response) => response.status === 422)).toHaveLength(3);

    const sixth = await create(env, 'one too many');
    expect(sixth.status).toBe(422);
    expect(await sixth.json()).toEqual({ error: 'You already have 5 access tokens. Revoke one first.' });

    const listed = (await (await worker.fetch(connectRequest('/connect/tokens', LIVE_SESSION), env, CTX)).json()) as {
      tokens: unknown[];
    };
    expect(listed.tokens).toHaveLength(5);
  });

  it('refuses a label that is missing, empty, too long or has a control character', async () => {
    const { env } = await connectedAccount();
    for (const label of [undefined, '', '   ', 'x'.repeat(61), 'line\nbreak', 7]) {
      const response = await worker.fetch(tokenPost('/connect/tokens/create', { label }), env, CTX);
      expect(response.status).toBe(400);
    }
    expect((await create(env, 'x'.repeat(60))).status).toBe(201);
  });

  it('notes a use at most once an hour', async () => {
    const { env } = await connectedAccount();
    const { token } = (await (await create(env)).json()) as { token: string };
    expect(await lastUsed(token)).toBeNull();

    await worker.fetch(mcpCall(token), env, CTX);
    const first = await lastUsed(token);
    expect(first).toBeGreaterThan(Date.now() - 60_000);

    // A fresh stamp is left alone.
    await db()
      .prepare('UPDATE tenant_tokens SET last_used_at = ? WHERE token_hash = ?')
      .bind(Date.now() - 10 * 60_000, await sha256Hex(token))
      .run();
    const recent = await lastUsed(token);
    await worker.fetch(mcpCall(token), env, CTX);
    expect(await lastUsed(token)).toBe(recent);

    // A stale one moves.
    await db()
      .prepare('UPDATE tenant_tokens SET last_used_at = ? WHERE token_hash = ?')
      .bind(Date.now() - 2 * 60 * 60_000, await sha256Hex(token))
      .run();
    await worker.fetch(mcpCall(token), env, CTX);
    expect(await lastUsed(token)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('passes through the same write gate as an OAuth call: refused without the opt-in, let through with it', async () => {
    const { env, tenantId } = await connectedAccount();
    const { token } = (await (await create(env)).json()) as { token: string };
    const write = () => mcpCall(token, 'tools/call', { name: 'zotero_create_item', arguments: {} });

    const refused = await worker.fetch(write(), env, CTX);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('writes are not enabled');

    await db().prepare('UPDATE tenants SET writes_opt_in = 1 WHERE id = ?').bind(tenantId).run();
    expect((await worker.fetch(write(), env, CTX)).status).not.toBe(403);
  });

  it('disconnecting takes every access token with the key, and leaves a hand-provisioned token alone', async () => {
    const { env, tenantId } = await connectedAccount();
    const { token } = (await (await create(env)).json()) as { token: string };
    await new TenantsRepository(db()).createTenantToken({ tenantId, tokenHash: await sha256Hex('pilot-token') });
    expect((await worker.fetch(mcpCall(token), env, CTX)).status).toBe(200);

    const response = await worker.fetch(connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'), env, CTX);
    expect(response.status).toBe(200);

    expect((await worker.fetch(mcpCall(token), env, CTX)).status).toBe(401);
    const left = await db().prepare('SELECT id FROM tenant_tokens WHERE tenant_id = ?').bind(tenantId).all();
    expect(left.results).toHaveLength(1);
    expect(left.results[0]?.id).toBeNull();
  });

  it("disconnecting also deletes the tenant's download links, and only that tenant's", async () => {
    const mine = await connectedAccount('link-owner');
    const other = await connectedAccount('link-bystander', OTHER_SESSION);
    const links = new FileLinksRepository(db());
    const now = Date.now();
    for (const [tenantId, hash] of [
      [mine.tenantId, 'mine-1'],
      [mine.tenantId, 'mine-2'],
      [other.tenantId, 'theirs'],
    ] as const) {
      await links.create({
        tokenHash: hash,
        tenantId,
        objectKey: `tenants/${tenantId}/pdfs/x.pdf`,
        filename: 'x.pdf',
        now,
      });
    }

    expect(
      (await worker.fetch(connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'), mine.env, CTX)).status,
    ).toBe(200);

    const left = await db().prepare('SELECT token_hash FROM file_links').all<{ token_hash: string }>();
    expect(left.results.map((row) => row.token_hash)).toEqual(['theirs']);
  });

  it('does not list a hand-provisioned token or count it against the five', async () => {
    const { env, tenantId } = await connectedAccount();
    await new TenantsRepository(db()).createTenantToken({ tenantId, tokenHash: await sha256Hex('pilot-token') });

    const listed = (await (await worker.fetch(connectRequest('/connect/tokens', LIVE_SESSION), env, CTX)).json()) as {
      tokens: unknown[];
    };
    expect(listed.tokens).toEqual([]);
    for (let index = 0; index < 5; index += 1) expect((await create(env, `agent ${index}`)).status).toBe(201);
  });

  it('needs a signed-in person on all three routes, and answers 503 when the session cannot be checked', async () => {
    const { env } = await connectedAccount();
    const signedOut = tenantsOn(null);
    expect((await worker.fetch(connectRequest('/connect/tokens', LIVE_SESSION), signedOut, CTX)).status).toBe(401);
    expect((await worker.fetch(connectRequest('/connect/tokens', null), env, CTX)).status).toBe(401);
    expect((await create(signedOut)).status).toBe(401);
    expect(
      (await worker.fetch(tokenPost('/connect/tokens/revoke', { id: '0123456789abcdef' }), signedOut, CTX)).status,
    ).toBe(401);
    expect((await worker.fetch(connectRequest('/connect/tokens/create', LIVE_SESSION), env, CTX)).status).toBe(405);

    const broken = {
      ...(TEST_ENV as unknown as Record<string, unknown>),
      AUTH: {
        validateConnectSession: async () => {
          throw new Error('no store could answer');
        },
        endConnectSession: async () => {},
      },
    } as unknown as Env;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await worker.fetch(connectRequest('/connect/tokens', LIVE_SESSION), broken, CTX)).status).toBe(503);
    logged.mockRestore();
  });

  it('answers the dashboard origin its preflight for the new routes and no other origin', async () => {
    const { env } = await connectedAccount();
    for (const [path, method] of [
      ['/connect/tokens', 'GET'],
      ['/connect/tokens/create', 'POST'],
      ['/connect/tokens/revoke', 'POST'],
    ] as const) {
      const preflight = await worker.fetch(
        new Request(new URL(path, RESOURCE), {
          method: 'OPTIONS',
          headers: { origin: DASHBOARD, 'access-control-request-method': method },
        }),
        env,
        CTX,
      );
      expect(preflight.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
      expect(preflight.headers.get('access-control-allow-methods')).toContain(method);
    }
    const foreign = await worker.fetch(
      new Request(new URL('/connect/tokens', RESOURCE), {
        headers: { origin: 'https://evil.example', cookie: `connect_session=${LIVE_SESSION}` },
      }),
      env,
      CTX,
    );
    expect(foreign.status).toBe(403);
  });
});

describe('/connect/state names a suspension, to its own session only (issue #111)', () => {
  // The sentence lives in `src/connect.ts` and is imported, not copied: a second copy here could keep
  // agreeing with an old promise after the real one changed (issue #149).
  const DEFAULT_REASON = SUSPENDED_DEFAULT_REASON;

  async function suspendedAccount(
    fixture = tenantA({ status: 'suspended' }),
    note: { at: number | null; reason: string | null } = {
      at: Date.UTC(2026, 11, 21, 2, 11),
      reason: 'Pilot is full.',
    },
  ): Promise<number> {
    await seed(fixture);
    await db()
      .prepare('UPDATE tenants SET suspended_at = ?, suspended_reason = ? WHERE id = ?')
      .bind(note.at, note.reason, fixture.id)
      .run();
    const row = await db()
      .prepare('SELECT account_id FROM tenants WHERE id = ?')
      .bind(fixture.id)
      .first<{ account_id: number }>();
    return Number(row?.account_id);
  }

  it('answers 200 with the stored note, before any Zotero call or key decryption', async () => {
    // A bogus ciphertext would make decryption answer an error body; the suspended body must not be that.
    const accountId = await suspendedAccount(tenantA({ status: 'suspended', credential: 'bogus' }));
    const fetchSpy = vi.mocked(globalThis.fetch);
    const response = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      // Whose account is paused, which matters as much here as on the connected
      // page: a person who sees "paused" still needs to know it is theirs.
      account: { email: null },
      connected: true,
      suspended: true,
      suspendedAt: '2026-12-21T02:11:00.000Z',
      reason: 'Pilot is full.',
      permissions: null,
      libraries: [],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('names the signed-in address, and never another account\u2019s', async () => {
    const accountId = await suspendedAccount(tenantA({ status: 'suspended' }));
    const other = await suspendedAccount(tenantB({ status: 'suspended' }), { at: null, reason: null });
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind('mine@example.com', accountId).run();
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind('theirs@example.com', other).run();

    const mine = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor({ accountId }), CTX);
    const mineBody = (await mine.json()) as { account?: unknown };
    expect(mineBody.account).toEqual({ email: 'mine@example.com' });

    // The other account's session answers its own address. Nothing in either
    // response carries the other one: the address is read by the session's own id.
    // `envFor` is what binds a session to an account in this suite, so the other
    // account simply gets its own binding; the request shape does not decide it.
    const theirs = await worker.fetch(
      connectRequest('/connect/state', LIVE_SESSION),
      envFor({ accountId: other }),
      CTX,
    );
    const body = JSON.stringify(await theirs.json());
    expect(JSON.parse(body).account).toEqual({ email: 'theirs@example.com' });
    expect(body).not.toContain('mine@example.com');
  });

  it('gives a blank or missing note the default sentence, and a missing instant null', async () => {
    for (const reason of [null, '', '   ']) {
      await resetSchema();
      const accountId = await suspendedAccount(tenantA({ status: 'suspended' }), { at: null, reason });
      const response = await worker.fetch(connectRequest('/connect/state', LIVE_SESSION), envFor({ accountId }), CTX);
      const body = (await response.json()) as { reason: string; suspendedAt: string | null; suspended: boolean };
      expect(body.suspended).toBe(true);
      expect(body.reason).toBe(DEFAULT_REASON);
      expect(body.suspendedAt).toBeNull();
    }
  });

  it('is 401 for an unknown session, and says nothing about any tenant', async () => {
    await suspendedAccount();
    const response = await worker.fetch(connectRequest('/connect/state', 'nobody'), envFor(null), CTX);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('suspended');
  });

  it("never shows account B's suspension to account A's session", async () => {
    // B is created first, so a query that ignores the account id would find B before A.
    await suspendedAccount(tenantB({ status: 'suspended' }));
    const a = tenantA();
    await seed(a);
    const accountA = Number(
      (await db().prepare('SELECT account_id FROM tenants WHERE id = ?').bind(a.id).first<{ account_id: number }>())
        ?.account_id,
    );
    const response = await worker.fetch(
      connectRequest('/connect/state', LIVE_SESSION),
      envFor({ accountId: accountA }),
      CTX,
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.suspended).toBeUndefined();
    expect(body.reason).toBeUndefined();
  });

  it('leaves /connect/usage and /mcp answering as they did', async () => {
    const fixture = tenantA({ status: 'suspended' });
    const accountId = await suspendedAccount(fixture);

    const usage = await worker.fetch(connectRequest('/connect/usage', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(usage.status).toBe(200);
    expect(await usage.text()).not.toContain('suspended');

    const mcp = await runTool('zotero_search', {}, fixture.token);
    const unknown = await runTool('zotero_search', {}, 'token-nobody');
    expect(mcp.status).toBe(401);
    expect(await mcp.text()).toBe(await unknown.text());
    expect((await invoke(connectRequest('/connect/key', LIVE_SESSION, 'GET'))).status).not.toBe(200);
  });
});

describe('GET /connect/payments (issue #168)', () => {
  interface Payment {
    rail: string;
    invoiceId?: string;
    amount: string;
    currency: string;
    status: string;
    createdAt?: number;
    paidAt?: number | null;
    redeemedAt?: number;
    days: number;
  }
  interface Page {
    payments: Payment[];
    nextCursor: string | null;
  }

  async function accountOf(tenantId: string): Promise<number> {
    const row = await db()
      .prepare('SELECT account_id FROM tenants WHERE id = ?')
      .bind(tenantId)
      .first<{ account_id: number }>();
    return Number(row?.account_id);
  }

  async function invoiceRow(
    tenantId: string,
    invoiceId: string,
    createdAt: number,
    status = 'pending',
    amount = '5.00',
  ): Promise<void> {
    await db()
      .prepare(
        'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, status, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        invoiceId,
        tenantId,
        amount,
        'USD',
        createdAt,
        status,
        status === 'paid' || status === 'reversed' ? createdAt + 1000 : null,
      )
      .run();
  }

  async function codeRow(
    hash: string,
    amount: string,
    createdAt: number,
    redeemedAt: number | null,
    tenantId: string | null,
  ): Promise<void> {
    await db()
      .prepare(
        'INSERT INTO donation_codes (code_hash, amount, created_at, redeemed_at, redeemed_tenant_id) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(hash, amount, createdAt, redeemedAt, tenantId)
      .run();
  }

  async function read(accountId: number, query = ''): Promise<Response> {
    return worker.fetch(connectRequest(`/connect/payments${query}`, LIVE_SESSION), envFor({ accountId }), CTX);
  }

  async function page(accountId: number, query = ''): Promise<Page> {
    const response = await read(accountId, query);
    expect(response.status).toBe(200);
    return (await response.json()) as Page;
  }

  it('a place reserved for an invoice PayPal has not named yet is not history (#206)', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-1', 2_000, 'paid', '10.00');
    // The row `POST /connect/donate` holds while it mints the invoice: a place
    // taken, no id to pay and no receipt to read.
    await invoiceRow('tenant-a', 'reserve:00000000000000000000000000000000', 3_000, 'pending', '10.00');

    const body = await page(await accountOf('tenant-a'));

    expect(body.payments.map((row) => row.invoiceId)).toEqual(['INV-1']);
    expect(body.nextCursor).toBeNull();
  });

  it('answers the contract shape, newest first, with no extra field on a row', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-OLD', 1_000, 'paid', '10.00');
    await invoiceRow('tenant-a', 'INV-NEW', 2_000, 'pending', '1.25');
    const response = await read(await accountOf('tenant-a'));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as Page;
    expect(Object.keys(body).sort()).toEqual(['account', 'nextCursor', 'payments']);
    expect(body.nextCursor).toBeNull();
    expect(body.payments).toEqual([
      {
        rail: 'PayPal',
        invoiceId: 'INV-NEW',
        amount: '1.25',
        currency: 'USD',
        status: 'pending',
        createdAt: 2_000,
        paidAt: null,
        days: 0,
      },
      {
        rail: 'PayPal',
        invoiceId: 'INV-OLD',
        amount: '10.00',
        currency: 'USD',
        status: 'paid',
        createdAt: 1_000,
        paidAt: 2_000,
        days: BOOST_DURATION_DAYS,
      },
    ]);
  });

  it('never shows a second tenant’s rows, and ignores a tenant parameter in the query', async () => {
    await seed(tenantA());
    await seed(tenantB());
    await invoiceRow('tenant-a', 'INV-A', 1_000);
    await invoiceRow('tenant-b', 'INV-B', 2_000, 'paid');

    const own = await page(await accountOf('tenant-a'));
    expect(own.payments.map((p) => p.invoiceId)).toEqual(['INV-A']);

    for (const query of ['?tenant=tenant-b', '?tenantId=tenant-b&tenant=tenant-b', '?account=tenant-b']) {
      const named = await page(await accountOf('tenant-a'), query);
      expect(
        named.payments.map((p) => p.invoiceId),
        query,
      ).toEqual(['INV-A']);
    }
    const other = await page(await accountOf('tenant-b'));
    expect(other.payments.map((p) => p.invoiceId)).toEqual(['INV-B']);
  });

  it('401 with no cookie, without asking AUTH, and 401 for a session AUTH does not know', async () => {
    const asked: string[] = [];
    const noCookie = await worker.fetch(
      connectRequest('/connect/payments', null),
      envFor(null, (id) => asked.push(id)),
      CTX,
    );
    expect(noCookie.status).toBe(401);
    expect(await noCookie.json()).toEqual({ error: 'Sign in to continue.' });
    expect(asked).toEqual([]);

    const unknown = await worker.fetch(connectRequest('/connect/payments', LIVE_SESSION), envFor(null), CTX);
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'Sign in to continue.' });
  });

  it('pages every row exactly once with the cursor, and the last page has no cursor', async () => {
    await seed(tenantA());
    for (let i = 1; i <= 7; i++) await invoiceRow('tenant-a', `INV-${i}`, i * 1_000);
    const accountId = await accountOf('tenant-a');

    const seen: string[] = [];
    let query = '?limit=3';
    const sizes: number[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const result = await page(accountId, query);
      sizes.push(result.payments.length);
      seen.push(...result.payments.map((p) => p.invoiceId ?? ''));
      if (result.nextCursor === null) break;
      expect(result.nextCursor).toBe(String(result.payments.at(-1)?.createdAt));
      query = `?limit=3&before=${result.nextCursor}`;
    }
    expect(sizes).toEqual([3, 3, 1]);
    expect(seen).toEqual(['INV-7', 'INV-6', 'INV-5', 'INV-4', 'INV-3', 'INV-2', 'INV-1']);
  });

  it('a page that ends exactly at the last row has no cursor', async () => {
    await seed(tenantA());
    for (let i = 1; i <= 3; i++) await invoiceRow('tenant-a', `INV-${i}`, i * 1_000);
    const result = await page(await accountOf('tenant-a'), '?limit=3');
    expect(result.payments).toHaveLength(3);
    expect(result.nextCursor).toBeNull();
  });

  it('defaults to 25 rows, caps limit at 100, and refuses a malformed limit or cursor', async () => {
    await seed(tenantA());
    const accountId = await accountOf('tenant-a');
    await db().batch(
      Array.from({ length: 120 }, (_, i) =>
        db()
          .prepare(
            "INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at) VALUES (?, 'tenant-a', '1.25', 'USD', ?)",
          )
          .bind(`INV-${i}`, 10_000 + i),
      ),
    );

    expect((await page(accountId)).payments).toHaveLength(25);
    expect((await page(accountId, '?limit=500')).payments).toHaveLength(100);
    expect((await page(accountId, '?limit=1')).payments).toHaveLength(1);
    for (const bad of [
      '?limit=0',
      '?limit=-1',
      '?limit=abc',
      '?limit=2.5',
      '?before=abc',
      '?before=-5',
      '?before=1e3',
    ]) {
      const response = await read(accountId, bad);
      expect(response.status, bad).toBe(400);
    }
  });

  it('carries the days a row bought: paid and reversed the boost length, pending and cancelled none', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-P', 4_000, 'paid');
    await invoiceRow('tenant-a', 'INV-R', 3_000, 'reversed');
    await invoiceRow('tenant-a', 'INV-W', 2_000, 'pending');
    await invoiceRow('tenant-a', 'INV-C', 1_000, 'cancelled');

    const rows = (await page(await accountOf('tenant-a'))).payments;
    expect(rows.map((p) => [p.invoiceId, p.status, p.days])).toEqual([
      ['INV-P', 'paid', BOOST_DURATION_DAYS],
      ['INV-R', 'reversed', BOOST_DURATION_DAYS],
      ['INV-W', 'pending', 0],
      ['INV-C', 'cancelled', 0],
    ]);
    expect(BOOST_DURATION_DAYS).toBe(30);
  });

  it('answers 200 with an empty list for a tenant with no invoices, and for an account with no tenant', async () => {
    await seed(tenantA());
    expect(await page(await accountOf('tenant-a'))).toEqual({
      account: { email: null },
      payments: [],
      nextCursor: null,
    });

    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: 'no-tenant-yet',
    });
    expect(await page(created.id)).toEqual({ account: { email: null }, payments: [], nextCursor: null });
  });

  it('a suspended tenant still reads its own history', async () => {
    await seed(tenantA({ status: 'suspended' }));
    await invoiceRow('tenant-a', 'INV-S', 1_000, 'paid');
    const result = await page(await accountOf('tenant-a'));
    expect(result.payments.map((p) => p.invoiceId)).toEqual(['INV-S']);
  });

  it('disconnecting leaves the money record and the boost intact, and the statement still names only money and days (#172)', async () => {
    await seed(tenantA());
    const accountId = await accountOf('tenant-a');
    const boostUntil = 1_766_300_000_000;
    await db().prepare("UPDATE tenants SET boost_until = ? WHERE id = 'tenant-a'").bind(boostUntil).run();
    await invoiceRow('tenant-a', 'INV-172', 1_000, 'paid', '10.00');
    await db()
      .prepare(
        "INSERT INTO donation_events (event_id, event_type, tenant_id, amount, received_at, outcome) VALUES ('evt-172', 'INVOICING.INVOICE.PAID', 'tenant-a', '10.00', 2_000, 'granted')",
      )
      .run();

    const response = await worker.fetch(
      connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'),
      envFor({ accountId }),
      CTX,
    );
    expect(response.status).toBe(200);

    const credential = await db()
      .prepare("SELECT COUNT(*) AS n FROM zotero_credentials WHERE tenant_id = 'tenant-a'")
      .first<{ n: number }>();
    expect(credential?.n).toBe(0);
    const invoice = await db()
      .prepare(
        "SELECT invoice_id, amount, currency, status FROM donation_invoices WHERE tenant_id = 'tenant-a' ORDER BY created_at",
      )
      .all<{ invoice_id: string; amount: string; currency: string; status: string }>();
    expect(invoice.results).toEqual([{ invoice_id: 'INV-172', amount: '10.00', currency: 'USD', status: 'paid' }]);
    const event = await db()
      .prepare("SELECT event_id, outcome FROM donation_events WHERE event_id = 'evt-172' AND tenant_id = 'tenant-a'")
      .first<{ event_id: string; outcome: string }>();
    expect(event).toEqual({ event_id: 'evt-172', outcome: 'granted' });
    const tenant = await db()
      .prepare("SELECT boost_until FROM tenants WHERE id = 'tenant-a'")
      .first<{ boost_until: number | null }>();
    expect(tenant?.boost_until).toBe(boostUntil);

    // The key is gone, the record is not: the same session still reads its own statement.
    const read = await worker.fetch(connectRequest('/connect/payments', LIVE_SESSION), envFor({ accountId }), CTX);
    expect(read.status).toBe(200);
    const text = await read.clone().text();
    const body = (await read.json()) as Page;
    expect(body.payments).toEqual([
      {
        rail: 'PayPal',
        invoiceId: 'INV-172',
        amount: '10.00',
        currency: 'USD',
        status: 'paid',
        createdAt: 1_000,
        paidAt: 2_000,
        days: BOOST_DURATION_DAYS,
      },
    ]);
    // Money and days only: no library title, item count or search history.
    expect(Object.keys(body.payments[0] as object).sort()).toEqual([
      'amount',
      'createdAt',
      'currency',
      'days',
      'invoiceId',
      'paidAt',
      'rail',
      'status',
    ]);
    expect(text).not.toMatch(/\b(title|item|items|count|search|library)\b/i);
  });

  it('answers no payer, funding, address, fee or total, and charges nothing', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-X', 1_000, 'paid');
    const accountId = await accountOf('tenant-a');
    const before = await db().prepare('SELECT COUNT(*) AS n FROM usage_daily').first<{ n: number }>();

    const response = await read(accountId);
    const text = await response.clone().text();
    const body = (await response.json()) as { account: { email: string | null }; payments: Record<string, unknown>[] };

    // The answer may name the account once, at the top: that is whose statement this
    // is. A row still carries none of it, which is what this test is for.
    expect(body.payments).toHaveLength(1);
    const row = JSON.stringify(body.payments[0]);
    expect(row).not.toMatch(/payer|email|address|fee|funding|total|sum|balance/i);
    expect(text).not.toMatch(/payer|funding|address|fee|total|sum|balance/i);
    const after = await db().prepare('SELECT COUNT(*) AS n FROM usage_daily').first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
  });

  it('names the statement’s own account, and no other', async () => {
    await seed(tenantA());
    await seed(tenantB());
    await invoiceRow('tenant-a', 'INV-A', 1_000, 'paid');
    const mine = await accountOf('tenant-a');
    const other = await accountOf('tenant-b');
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind('payer@example.com', mine).run();
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind('stranger@example.com', other).run();

    const response = await read(mine);
    const body = (await response.json()) as { account: { email: string | null } };
    expect(body.account).toEqual({ email: 'payer@example.com' });

    const theirs = await (await read(other)).text();
    expect(theirs).toContain('stranger@example.com');
    expect(theirs).not.toContain('payer@example.com');
  });

  it('only GET: a POST is 405', async () => {
    const response = await worker.fetch(
      connectRequest('/connect/payments', LIVE_SESSION, 'POST'),
      envFor({ accountId: 1 }),
      CTX,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
  });

  it('answers the dashboard with its CORS headers and a foreign origin with 403', async () => {
    await seed(tenantA());
    const accountId = await accountOf('tenant-a');
    const dashboard = new Request(new URL('/connect/payments', RESOURCE), {
      headers: { cookie: `connect_session=${LIVE_SESSION}`, origin: DASHBOARD },
    });
    const ok = await worker.fetch(dashboard, envFor({ accountId }), CTX);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe(DASHBOARD);
    expect(ok.headers.get('access-control-allow-credentials')).toBe('true');

    const foreign = new Request(new URL('/connect/payments', RESOURCE), {
      headers: { cookie: `connect_session=${LIVE_SESSION}`, origin: 'https://evil.example' },
    });
    const refused = await worker.fetch(foreign, envFor({ accountId }), CTX);
    expect(refused.status).toBe(403);
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('merges redeemed codes beside PayPal payments, each with its rail and no code identity (#171)', async () => {
    await seed(tenantA());
    await seed(tenantB());
    await invoiceRow('tenant-a', 'INV-OLD', 1_000, 'paid', '10.00');
    await invoiceRow('tenant-a', 'INV-NEW', 3_000, 'pending', '1.25');
    await codeRow('hash-spent', '25.00', 500, 2_000, 'tenant-a');
    await codeRow('hash-unspent', '25.00', 500, null, null);
    await codeRow('hash-other', '50.00', 500, 2_500, 'tenant-b');
    const accountId = await accountOf('tenant-a');

    const response = await read(accountId);
    expect(response.status).toBe(200);
    const text = await response.clone().text();
    const body = (await response.json()) as Page;

    expect(body.nextCursor).toBeNull();
    expect(body.payments).toEqual([
      {
        rail: 'PayPal',
        invoiceId: 'INV-NEW',
        amount: '1.25',
        currency: 'USD',
        status: 'pending',
        createdAt: 3_000,
        paidAt: null,
        days: 0,
      },
      {
        rail: 'code',
        amount: '25.00',
        currency: 'USD',
        status: 'redeemed',
        redeemedAt: 2_000,
        days: BOOST_DURATION_DAYS,
      },
      {
        rail: 'PayPal',
        invoiceId: 'INV-OLD',
        amount: '10.00',
        currency: 'USD',
        status: 'paid',
        createdAt: 1_000,
        paidAt: 2_000,
        days: BOOST_DURATION_DAYS,
      },
    ]);
    const code = body.payments.find((row) => row.rail === 'code');
    expect(Object.keys(code as object).sort()).toEqual(['amount', 'currency', 'days', 'rail', 'redeemedAt', 'status']);
    expect(text).not.toContain('hash-spent');
    expect(text).not.toContain('hash-other');
    expect(text).not.toMatch(/"(id|codeHash|code)":/);
    expect(text).not.toMatch(/payer|funding|address|fee|total|sum|balance/i);

    const named = await page(accountId, '?tenant=tenant-b');
    expect(named.payments).toEqual(body.payments);
  });

  it('pages across both tables on the instant cursor, keeping an equal-instant tie whole (#171)', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-T', 2_000, 'paid', '10.00');
    await codeRow('hash-t', '25.00', 500, 2_000, 'tenant-a');
    await invoiceRow('tenant-a', 'INV-OLD', 1_000, 'pending', '1.25');
    await codeRow('hash-old', '25.00', 500, 1_000, 'tenant-a');
    const accountId = await accountOf('tenant-a');

    const pages: string[][] = [];
    let query = '?limit=1';
    for (let guard = 0; guard < 10; guard++) {
      const result = await page(accountId, query);
      pages.push(result.payments.map((p) => (p.rail === 'code' ? `code:${p.redeemedAt}` : `paypal:${p.invoiceId}`)));
      if (result.nextCursor === null) break;
      query = `?limit=1&before=${result.nextCursor}`;
    }

    expect(pages).toEqual([
      ['paypal:INV-T', 'code:2000'],
      ['paypal:INV-OLD', 'code:1000'],
    ]);
  });

  it('still shows a suspended tenant its own redeemed codes (#171)', async () => {
    await seed(tenantA({ status: 'suspended' }));
    await invoiceRow('tenant-a', 'INV-S', 1_000, 'paid');
    await codeRow('hash-s', '25.00', 500, 2_000, 'tenant-a');

    const result = await page(await accountOf('tenant-a'));
    expect(result.payments.map((p) => p.rail)).toEqual(['code', 'PayPal']);
  });

  it('keeps a redeemed code out of every statement after its tenant was deleted (#171)', async () => {
    await seed(tenantA());
    await seed(tenantB());
    await codeRow('hash-gone', '25.00', 500, 2_000, 'tenant-b');
    await db().prepare("DELETE FROM tenants WHERE id = 'tenant-b'").run();

    const stored = await db()
      .prepare("SELECT redeemed_at, redeemed_tenant_id FROM donation_codes WHERE code_hash = 'hash-gone'")
      .first<{ redeemed_at: number | null; redeemed_tenant_id: string | null }>();
    expect(stored).toEqual({ redeemed_at: 2_000, redeemed_tenant_id: null });
    const body = await page(await accountOf('tenant-a'));
    expect(body.payments).toEqual([]);
  });
});

describe('GET /connect/payments/{invoiceId} (issue #170)', () => {
  async function accountOf(tenantId: string): Promise<number> {
    const row = await db()
      .prepare('SELECT account_id FROM tenants WHERE id = ?')
      .bind(tenantId)
      .first<{ account_id: number }>();
    return Number(row?.account_id);
  }

  async function invoiceRow(tenantId: string, invoiceId: string, status: string): Promise<void> {
    await db()
      .prepare(
        'INSERT INTO donation_invoices (invoice_id, tenant_id, amount, currency, created_at, status, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        invoiceId,
        tenantId,
        '5.00',
        'USD',
        1_000,
        status,
        status === 'paid' || status === 'reversed' ? 2_000 : null,
      )
      .run();
  }

  async function read(accountId: number | null, id: string, session: string | null = LIVE_SESSION) {
    return worker.fetch(
      connectRequest(`/connect/payments/${id}`, session),
      envFor(accountId === null ? null : { accountId }),
      CTX,
    );
  }

  it('answers the caller’s own invoice, with the days it bought and no boost end', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-OWN', 'paid');
    const response = await read(await accountOf('tenant-a'), 'INV-OWN');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      invoiceId: 'INV-OWN',
      amount: '5.00',
      currency: 'USD',
      status: 'paid',
      createdAt: 1_000,
      paidAt: 2_000,
      days: BOOST_DURATION_DAYS,
    });
  });

  it('answers a pending invoice with no days, so the page can say why it has no receipt', async () => {
    await seed(tenantA());
    await invoiceRow('tenant-a', 'INV-WAIT', 'pending');
    const body = (await (await read(await accountOf('tenant-a'), 'INV-WAIT')).json()) as {
      status: string;
      days: number;
    };
    expect(body).toMatchObject({ status: 'pending', days: 0 });
  });

  it('another tenant’s invoice is 404, never 403, the same answer as an unknown id', async () => {
    await seed(tenantA());
    await seed(tenantB());
    await invoiceRow('tenant-b', 'INV-THEIRS', 'paid');
    const theirs = await read(await accountOf('tenant-a'), 'INV-THEIRS');
    const unknown = await read(await accountOf('tenant-a'), 'INV-NOPE');
    expect(theirs.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await theirs.json()).toEqual(await unknown.json());
  });

  it('a malformed id is the same 404', async () => {
    await seed(tenantA());
    for (const id of ['%E0%A4%A', 'a%20b', "x'--", 'A'.repeat(65)]) {
      expect((await read(await accountOf('tenant-a'), id)).status, id).toBe(404);
    }
  });

  it('signed out is 401', async () => {
    const response = await read(null, 'INV-OWN', null);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Sign in to continue.' });
  });
});

/**
 * Issues #135 and #247: the mail a key added or removed sends, with Mailjet stubbed next
 * to Zotero. One mail per recorded event, keyed on the audit row. The send log is read
 * straight from the D1 binding, and the provider is a counter: "no second send" is
 * asserted on both.
 */
describe('key mails on connect and disconnect', () => {
  const MAIL_ENV = { MAILJET_API_KEY: 'mj-test-api-key', MAILJET_SECRET_KEY: 'mj-test-secret-key' };
  const ADDRESS = 'reader@example.com';
  const MAILJET_SUCCESS =
    '{"Messages":[{"Status":"success","To":[{"Email":"reader@example.com","MessageUUID":"u-1","MessageID":1152921512345678901,"MessageHref":"x"}]}]}';
  const SECOND_KEY = 'Rt5Yh8Jk2Ns6Qa9Wd4Ze1X';

  let mailjet: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

  interface LogRow {
    tenant_id: string;
    template: string;
    idempotency_key: string;
    recipient: string;
    status: string;
  }

  async function logRows(): Promise<LogRow[]> {
    return (
      await db()
        .prepare('SELECT tenant_id, template, idempotency_key, recipient, status FROM email_log ORDER BY id')
        .all<LogRow>()
    ).results;
  }

  /** A signed-in account with an address on file, as the Google sign-in leaves it. */
  async function accountWithEmail(email: string | null = ADDRESS): Promise<number> {
    const id = await account();
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind(email, id).run();
    return id;
  }

  /** Zotero as the suite stubs it, with the second key accepted too, plus a Mailjet counter. */
  function stubZoteroAndMailjet(): void {
    const keys = new Set([ZOTERO_KEY, SECOND_KEY]);
    mailjet = vi.fn(async (_url: string, _init?: RequestInit) => new Response(MAILJET_SUCCESS));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url,
        );
        if (url.hostname === new URL(MAILJET_SEND_URL).hostname) return mailjet(url.href, init);
        expect(url.hostname).toBe('api.zotero.org');
        const sent = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
        if (url.pathname === '/keys/current') {
          if (zotero.keyStatus !== 200 || !keys.has(sent)) {
            return new Response(JSON.stringify({ error: 'Invalid key' }), { status: 401 });
          }
          return Response.json({ userID: USER_ID, username: 'Reader', access: zotero.access });
        }
        if (url.pathname === `/users/${USER_ID}/groups`) return Response.json(zotero.groups);
        throw new Error(`unexpected fetch: ${url.href}`);
      }),
    );
  }

  beforeEach(async () => {
    await db().prepare('DROP TABLE IF EXISTS email_log').run();
    const sql = migration0021
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    await db().batch(sql.map((statement) => db().prepare(statement)));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubZoteroAndMailjet();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Every message the provider was asked to send, as one string: subject, text and HTML. */
  function sentBodies(): string {
    return mailjet.mock.calls.map(([, init]) => String(init?.body)).join('\n');
  }

  async function auditIds(): Promise<{ id: number; action: string }[]> {
    return (await db().prepare('SELECT id, action FROM audit_events ORDER BY id').all<{ id: number; action: string }>())
      .results;
  }

  function disconnect(env: Env): Promise<Response> {
    return worker.fetch(connectRequest('/connect/disconnect', LIVE_SESSION, 'POST'), env, CTX);
  }

  it('a: a key added sends one key-added to the account address, with no part of the key', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);

    const first = await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX);
    expect(first.status).toBe(200);

    const [event] = await auditIds();
    expect(event?.action).toBe('connect');
    expect(await logRows()).toEqual([
      {
        tenant_id: `acct_${accountId}`,
        template: 'key-added',
        idempotency_key: `key-added:${event?.id}`,
        recipient: ADDRESS,
        status: 'sent',
      },
    ]);
    expect(mailjet).toHaveBeenCalledTimes(1);

    const [url, init] = mailjet.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(MAILJET_SEND_URL);
    const message = (JSON.parse(String(init.body)) as { Messages: Record<string, unknown>[] }).Messages[0] as Record<
      string,
      unknown
    >;
    expect(message.To).toEqual([{ Email: ADDRESS }]);
    expect(message.From).toEqual({ Email: 'notices@eisora.syn-forge.com', Name: 'Eisora' });
    expect(String(message.TextPart)).toContain(RESOURCE);
    expectNoKeyMaterial(sentBodies());
  });

  it('b: connect, rotate and disconnect make three rows under three distinct keys, one per template and audit id', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);

    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);
    expect((await worker.fetch(postKey(LIVE_SESSION, SECOND_KEY), env, CTX)).status).toBe(200);
    expect((await disconnect(env)).status).toBe(200);

    const events = await auditIds();
    expect(events.map((event) => event.action)).toEqual(['connect', 'credential_rotated', 'disconnect']);
    const rows = await logRows();
    expect(rows.map((row) => [row.template, row.idempotency_key])).toEqual([
      ['key-added', `key-added:${events[0]?.id}`],
      ['key-added', `key-added:${events[1]?.id}`],
      ['key-removed', `key-removed:${events[2]?.id}`],
    ]);
    expect(new Set(rows.map((row) => row.idempotency_key)).size).toBe(3);
    expect(mailjet).toHaveBeenCalledTimes(3);
    expectNoKeyMaterial(sentBodies());
  });

  it('c: a second connect with a different key sends a second key-added, not a duplicate', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);

    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);
    expect((await worker.fetch(postKey(LIVE_SESSION, SECOND_KEY), env, CTX)).status).toBe(200);

    const rows = await logRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.template)).toEqual(['key-added', 'key-added']);
    expect(rows.map((row) => row.status)).toEqual(['sent', 'sent']);
    expect(mailjet).toHaveBeenCalledTimes(2);
  });

  it('c2: the same key pasted again is a second recorded event, so it is a second mail', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);

    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);

    expect(await auditIds()).toHaveLength(2);
    expect(await logRows()).toHaveLength(2);
    expect(mailjet).toHaveBeenCalledTimes(2);
  });

  it('d: a refused key and a key without personal-library access send nothing and claim nothing', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);

    zotero.keyStatus = 401;
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(422);

    zotero = defaultZotero();
    zotero.access = { user: { library: false, write: false, files: false, notes: false }, groups: {} };
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(422);

    expect((await worker.fetch(postKey(LIVE_SESSION, 'not a key!'), env, CTX)).status).toBe(400);

    expect(mailjet).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
    expect(await credentialCount(accountId)).toBe(0);
  });

  it('the address is the account row, not anything the request carried', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);
    const request = new Request(new URL('/connect/key', RESOURCE), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `connect_session=${LIVE_SESSION}` },
      body: JSON.stringify({ key: ZOTERO_KEY, email: 'attacker@example.net', to: 'attacker@example.net' }),
    });

    expect((await worker.fetch(request, env, CTX)).status).toBe(200);
    expect((await logRows()).map((row) => row.recipient)).toEqual([ADDRESS]);
  });

  it('d2: when the credential write fails no mail is claimed or sent', async () => {
    const accountId = await accountWithEmail();
    const real = db();
    // D1 down for the credential transaction only: `replaceCredential` is the one caller of `batch`.
    const failing = {
      prepare: (query: string) => real.prepare(query),
      batch: async () => {
        throw new Error('d1: batch failed');
      },
    };
    const env = envFor({ accountId }, () => {}, { ...MAIL_ENV, DB: failing });

    await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX).catch(() => null);

    expect(await credentialCount(accountId)).toBe(0);
    expect(mailjet).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([]);
  });

  it('a failed send still answers 200 with the credential stored', async () => {
    const accountId = await accountWithEmail();
    mailjet.mockImplementation(async () => new Response('{}', { status: 500 }));

    const response = await worker.fetch(
      postKey(LIVE_SESSION, ZOTERO_KEY),
      envFor({ accountId }, () => {}, MAIL_ENV),
      CTX,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connected: true, zoteroUserId: String(USER_ID) });
    expect(await credentialCount(accountId)).toBe(1);
    expect((await logRows()).map((row) => row.status)).toEqual(['failed']);
  });

  it('f: two concurrent disconnects remove the key once: one audit row and one key-removed mail (#381)', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);
    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);

    // Hold both requests at the credential DELETE until each has reached it, so each has read the credential (the old
    // code's check) before either deletes it.
    const realDb = env.DB;
    let arrived = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = {
      ...(env as unknown as Record<string, unknown>),
      DB: new Proxy(realDb, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (property !== 'prepare' || typeof value !== 'function') return value;
          return (sql: string) => {
            const statement = (value as (sql: string) => D1PreparedStatement).call(target, sql);
            if (!sql.startsWith('DELETE FROM zotero_credentials')) return statement;
            return new Proxy(statement, {
              get(inner, name) {
                const member = Reflect.get(inner, name, inner) as unknown;
                if (name === 'bind' && typeof member === 'function') {
                  return (...args: unknown[]) => {
                    const bound = (member as (...a: unknown[]) => D1PreparedStatement).apply(inner, args);
                    return new Proxy(bound, {
                      get(boundInner, boundName) {
                        const run = Reflect.get(boundInner, boundName, boundInner) as unknown;
                        if ((boundName === 'first' || boundName === 'run') && typeof run === 'function') {
                          return async (...rest: unknown[]) => {
                            arrived += 1;
                            if (arrived >= 2) release();
                            await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 500))]);
                            return (run as (...a: unknown[]) => Promise<unknown>).apply(boundInner, rest);
                          };
                        }
                        return typeof run === 'function' ? run.bind(boundInner) : run;
                      },
                    });
                  };
                }
                return typeof member === 'function' ? member.bind(inner) : member;
              },
            });
          };
        },
      }),
    } as unknown as Env;

    const [one, two] = await Promise.all([disconnect(held), disconnect(held)]);
    expect([one.status, two.status]).toEqual([200, 200]);

    expect((await auditIds()).filter((event) => event.action === 'disconnect')).toHaveLength(1);
    expect((await logRows()).filter((row) => row.template === 'key-removed')).toHaveLength(1);
    const credentials = await db()
      .prepare('SELECT COUNT(*) AS count FROM zotero_credentials')
      .first<{ count: number }>();
    expect(credentials?.count).toBe(0);
  });

  it('e: disconnecting a tenant with no credential, the idempotent repeat, sends no second key-removed', async () => {
    const accountId = await accountWithEmail();
    const env = envFor({ accountId }, () => {}, MAIL_ENV);

    expect((await worker.fetch(postKey(LIVE_SESSION, ZOTERO_KEY), env, CTX)).status).toBe(200);
    expect((await disconnect(env)).status).toBe(200);
    expect((await logRows()).map((row) => row.template)).toEqual(['key-added', 'key-removed']);

    expect((await disconnect(env)).status).toBe(200);
    expect((await logRows()).map((row) => row.template)).toEqual(['key-added', 'key-removed']);
    expect(mailjet).toHaveBeenCalledTimes(2);
  });
});

/**
 * Issue #248: the mail an access token created or revoked sends. Mailjet is a counter next to the Zotero
 * stub; the send log is read straight from D1. The label is the only customer text in any message, and the
 * token value must appear in none.
 */
describe('token mails on create and revoke (issue #248)', () => {
  const MAIL_ENV = { MAILJET_API_KEY: 'mj-test-api-key', MAILJET_SECRET_KEY: 'mj-test-secret-key' };
  const ADDRESS = 'reader@example.com';
  const MAILJET_SUCCESS =
    '{"Messages":[{"Status":"success","To":[{"Email":"reader@example.com","MessageUUID":"u-1","MessageID":1152921512345678901,"MessageHref":"x"}]}]}';
  const OTHER = 'other-session-id-000000000000000';

  let mailjet: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

  interface LogRow {
    tenant_id: string;
    template: string;
    idempotency_key: string;
    recipient: string;
    status: string;
  }

  async function logRows(): Promise<LogRow[]> {
    return (
      await db()
        .prepare(
          "SELECT tenant_id, template, idempotency_key, recipient, status FROM email_log WHERE template LIKE 'token-%' ORDER BY id",
        )
        .all<LogRow>()
    ).results;
  }

  /** Every message the provider was asked to send since the last `mailjet.mockClear()`, parsed. */
  function sentMessages(): { To: { Email: string }[]; Subject: string; TextPart: string; HTMLPart: string }[] {
    return mailjet.mock.calls.map(
      ([, init]) =>
        (
          JSON.parse(String(init?.body)) as {
            Messages: { To: { Email: string }[]; Subject: string; TextPart: string; HTMLPart: string }[];
          }
        ).Messages[0] as { To: { Email: string }[]; Subject: string; TextPart: string; HTMLPart: string },
    );
  }

  async function sha256Hex(value: string): Promise<string> {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
    return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function tokenPost(path: string, body: unknown, cookie: string = LIVE_SESSION): Request {
    return new Request(new URL(path, RESOURCE), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `connect_session=${cookie}` },
      body: JSON.stringify(body),
    });
  }

  /** An account with an address and a stored key. The key's own mail is cleared so only token mails are counted. */
  async function connected(subject: string, session: string): Promise<{ env: Env; session: string; tenantId: string }> {
    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: subject,
    });
    await db().prepare('UPDATE accounts SET email = ? WHERE id = ?').bind(ADDRESS, created.id).run();
    await new AdmissionRepository(db()).admit({ tenantId: `acct_${created.id}`, at: Date.now(), by: 'test' });
    const env = envFor({ accountId: created.id }, () => {}, { TENANCY_MODE: 'on', ...MAIL_ENV });
    expect((await worker.fetch(postKey(session, ZOTERO_KEY), env, CTX)).status).toBe(200);
    mailjet.mockClear();
    return { env, session, tenantId: `acct_${created.id}` };
  }

  async function create(
    who: { env: Env; session: string },
    label = 'Claude Desktop',
  ): Promise<{ id: string; label: string; token: string }> {
    const response = await worker.fetch(tokenPost('/connect/tokens/create', { label }, who.session), who.env, CTX);
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string; label: string; token: string };
  }

  beforeEach(async () => {
    await db().prepare('DROP TABLE IF EXISTS email_log').run();
    const sql = migration0021
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    await db().batch(sql.map((statement) => db().prepare(statement)));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mailjet = vi.fn(async (_url: string, _init?: RequestInit) => new Response(MAILJET_SUCCESS));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url,
        );
        if (url.hostname === new URL(MAILJET_SEND_URL).hostname) return mailjet(url.href, init);
        expect(url.hostname).toBe('api.zotero.org');
        if (url.pathname === '/keys/current') {
          return Response.json({ userID: USER_ID, username: 'Reader', access: zotero.access });
        }
        if (url.pathname === `/users/${USER_ID}/groups`) return Response.json(zotero.groups);
        throw new Error(`unexpected fetch: ${url.href}`);
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a: creating a token sends one token-created naming the label, to the account address', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    const made = await create(mine, 'Claude Desktop');

    expect(await logRows()).toEqual([
      {
        tenant_id: mine.tenantId,
        template: 'token-created',
        idempotency_key: `token-created:${made.id}`,
        recipient: ADDRESS,
        status: 'sent',
      },
    ]);
    expect(mailjet).toHaveBeenCalledTimes(1);
    const [message] = sentMessages();
    expect(message?.To).toEqual([{ Email: ADDRESS }]);
    expect(message?.TextPart).toContain('"Claude Desktop"');
    expect(message?.TextPart).toContain('at most five');
    expect(message?.TextPart).toContain('cannot be shown again');
    // No machine timestamp in a letter. The send happens inside the request that made
    // the token, so the mail's own `Date` header is the record; rendering a clock into
    // the body would be printing a log line at a customer, and it is a clock read a
    // template does not get to take.
    expect(message?.TextPart).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('b: revoking a token sends one token-revoked, keyed on the token id', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    const made = await create(mine);
    mailjet.mockClear();

    const revoked = await worker.fetch(tokenPost('/connect/tokens/revoke', { id: made.id }), mine.env, CTX);
    expect(revoked.status).toBe(200);

    expect((await logRows()).filter((row) => row.template === 'token-revoked')).toEqual([
      {
        tenant_id: mine.tenantId,
        template: 'token-revoked',
        idempotency_key: `token-revoked:${made.id}`,
        recipient: ADDRESS,
        status: 'sent',
      },
    ]);
    expect(mailjet).toHaveBeenCalledTimes(1);
    expect(sentMessages()[0]?.TextPart).toContain('no longer works');
  });

  it('c: two tokens created back to back send two mails under two different keys', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    const first = await create(mine, 'one');
    const second = await create(mine, 'two');

    const rows = await logRows();
    expect(rows.map((row) => row.idempotency_key)).toEqual([`token-created:${first.id}`, `token-created:${second.id}`]);
    expect(new Set(rows.map((row) => row.idempotency_key)).size).toBe(2);
    expect(mailjet).toHaveBeenCalledTimes(2);
  });

  it("d: revoking a token that is not the caller's, the 404, sends nothing and claims nothing", async () => {
    const mine = await connected('owner', LIVE_SESSION);
    const stranger = await connected('stranger', OTHER);
    const made = await create(mine);
    mailjet.mockClear();
    const before = await logRows();

    const refused = await worker.fetch(tokenPost('/connect/tokens/revoke', { id: made.id }, OTHER), stranger.env, CTX);
    expect(refused.status).toBe(404);
    expect(await logRows()).toEqual(before);
    expect(mailjet).not.toHaveBeenCalled();

    // The owner's repeat of a revoke that already happened is the same 404 and the same silence.
    expect((await worker.fetch(tokenPost('/connect/tokens/revoke', { id: made.id }), mine.env, CTX)).status).toBe(200);
    mailjet.mockClear();
    expect((await worker.fetch(tokenPost('/connect/tokens/revoke', { id: made.id }), mine.env, CTX)).status).toBe(404);
    expect(mailjet).not.toHaveBeenCalled();
    expect((await logRows()).filter((row) => row.template === 'token-revoked')).toHaveLength(1);
  });

  it('e: no message, and no log row, contains the token, its hash, or any prefix of either', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    const made = await create(mine);
    expect((await worker.fetch(tokenPost('/connect/tokens/revoke', { id: made.id }), mine.env, CTX)).status).toBe(200);

    const hash = await sha256Hex(made.token);
    const everything = `${mailjet.mock.calls.map(([, init]) => String(init?.body)).join('\n')}\n${JSON.stringify(
      (await db().prepare('SELECT * FROM email_log').all()).results,
    )}`;
    expect(mailjet).toHaveBeenCalledTimes(2);
    expect(everything).not.toContain(made.token);
    expect(everything).not.toContain(hash);
    // Every prefix of eight characters or more: shorter ones are common English or hex and prove nothing.
    for (let length = 8; length <= made.token.length; length += 1) {
      expect(everything).not.toContain(made.token.slice(0, length));
    }
    for (let length = 8; length <= hash.length; length += 1) {
      expect(everything).not.toContain(hash.slice(0, length));
    }
  });

  it('f: a label with <, & and " is escaped in the HTML part and unescaped in the text part', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    await create(mine, '<b>R&D "lab"</b>');

    const [message] = sentMessages();
    expect(message?.HTMLPart).toContain('&lt;b&gt;R&amp;D &quot;lab&quot;&lt;/b&gt;');
    expect(message?.HTMLPart).not.toContain('<b>');
    expect(message?.TextPart).toContain('"<b>R&D "lab"</b>"');
    expect(message?.Subject).not.toContain('R&D');
  });

  it('g: a long label is cut to forty characters with an ellipsis; the stored label is not changed', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    const label = 'x'.repeat(60);
    const made = await create(mine, label);

    expect(made.label).toBe(label);
    const [message] = sentMessages();
    expect(message?.TextPart).toContain(`"${'x'.repeat(40)}..."`);
    expect(message?.TextPart).not.toContain('x'.repeat(41));
  });

  it('a failed send never changes the 201 or the 200', async () => {
    const mine = await connected('owner', LIVE_SESSION);
    mailjet.mockImplementation(async () => new Response('{}', { status: 500 }));

    const made = await create(mine);
    expect((await worker.fetch(tokenPost('/connect/tokens/revoke', { id: made.id }), mine.env, CTX)).status).toBe(200);
    expect((await logRows()).map((row) => row.status)).toEqual(['failed', 'failed']);
  });
});
