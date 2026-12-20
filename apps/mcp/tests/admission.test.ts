import { AdmissionRepository, TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISCLOSURE, runAdmit } from '../scripts/admit.mjs';
import worker from '../src/index';
import { acquireRender, releaseRender } from '../src/rendergate';
import {
  bodyOf,
  db,
  invoke,
  resetSchema,
  runTool,
  seed,
  stubUpstream,
  tenantA,
  tenantEnv,
  toolRequest,
  upstreamCalls,
} from './helpers/isolation';

/**
 * Beta admission: the operator's allow-list at the request boundary (issue #30).
 *
 * Before this slice `ensureTenant` created a tenant on first sign-in, so anyone
 * with a Google account was inside the product. These cases pin the two halves
 * of the fix: an unadmitted tenant gets `403 not_admitted` on every path that
 * hands it a capability, and spends nothing on the way out; an admitted tenant
 * behaves exactly as before; `/connect/state` is the one route that answers an
 * unadmitted account, with `admitted: false`; and a missing or unknown
 * credential is still the `401` it was.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const RESOURCE = 'https://example.com';
const SESSION = 'live-session-id-0000000000000000';
const TOKEN = tenantA().token;
const TENANT = tenantA().id;

/** The authorization Worker's RPC surface, stubbed to sign `SESSION` in as one account. */
function envFor(accountId: number): Env {
  return tenantEnv({
    AUTH: {
      validateConnectSession: async (id: string) => (id === SESSION ? { accountId } : null),
      endConnectSession: async () => {},
    },
  });
}

function connectRequest(pathname: string, method = 'GET', body?: unknown): Request {
  const headers: Record<string, string> = { cookie: `connect_session=${SESSION}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(new URL(pathname, RESOURCE), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function accountIdOf(tenantId: string): Promise<number> {
  const row = await db()
    .prepare('SELECT account_id FROM tenants WHERE id = ?')
    .bind(tenantId)
    .first<{ account_id: number }>();
  if (row === null) throw new Error(`no tenant ${tenantId}`);
  return row.account_id;
}

async function refusalOf(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: 'Your account is not admitted to the beta yet. We will email you when it is.',
    code: 'not_admitted',
  });
}

beforeEach(async () => {
  await resetSchema();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('an admitted tenant', () => {
  it('1: uses /mcp normally and reaches /connect/donate and /connect/usage', async () => {
    const fixture = tenantA();
    await seed(fixture);
    stubUpstream((call) => {
      if (call.url.pathname === '/keys/current') {
        return Response.json({
          userID: Number(fixture.zoteroUserId),
          username: fixture.username,
          access: fixture.access,
        });
      }
      if (call.url.pathname === `/users/${fixture.zoteroUserId}/groups`) return Response.json([]);
      return Response.json([]);
    });

    // The catalogue: no tool call, so nothing is charged and nothing is reached.
    const catalogue = await invoke(
      new Request(new URL('/mcp', RESOURCE), {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    );
    expect(catalogue.status).toBe(200);

    // A real tool call, through the same gate and the same daily charge.
    const search = await runTool('zotero_search', { q: 'attention' }, TOKEN);
    expect(search.status).toBe(200);
    expect(await bodyOf(search)).not.toHaveProperty('error');
    const weight = await db()
      .prepare('SELECT weight FROM usage_daily WHERE tenant_id = ?')
      .bind(TENANT)
      .first<{ weight: number }>();
    expect(weight?.weight).toBe(1);

    // The donate route is reachable: a bad amount is its own 422, not the gate's
    // 403. The full invoice flow is `donate.test.ts`.
    const accountId = await accountIdOf(TENANT);
    const donate = await worker.fetch(
      connectRequest('/connect/donate', 'POST', { amount: 'not-money' }),
      envFor(accountId),
      CTX,
    );
    expect(donate.status).toBe(422);

    const usage = await worker.fetch(connectRequest('/connect/usage'), envFor(accountId), CTX);
    expect(usage.status).toBe(200);
  });
});

describe('an unadmitted tenant', () => {
  it('2: is refused 403 not_admitted on /mcp and every Connect route that grants a capability', async () => {
    await seed(tenantA(), { admitted: false });
    const owner = await accountIdOf(TENANT);
    stubUpstream(() => {
      throw new Error('an unadmitted request reached an upstream');
    });

    await refusalOf(await runTool('zotero_search', {}, TOKEN));
    await refusalOf(
      await worker.fetch(connectRequest('/connect/donate', 'POST', { amount: '5.00' }), envFor(owner), CTX),
    );
    await refusalOf(await worker.fetch(connectRequest('/connect/key', 'POST', { key: 'abc' }), envFor(owner), CTX));
    await refusalOf(
      await worker.fetch(connectRequest('/connect/tokens/create', 'POST', { label: 'agent' }), envFor(owner), CTX),
    );
    await refusalOf(await worker.fetch(connectRequest('/connect/usage'), envFor(owner), CTX));
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('refuses a first key paste without creating a tenant row', async () => {
    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: 'never-admitted',
    });
    stubUpstream(() => {
      throw new Error('an unadmitted key paste reached Zotero');
    });

    await refusalOf(
      await worker.fetch(connectRequest('/connect/key', 'POST', { key: 'abc' }), envFor(created.id), CTX),
    );
    const rows = await db()
      .prepare('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?')
      .bind(created.id)
      .first<{ count: number }>();
    expect(rows?.count).toBe(0);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('3: /connect/state answers 200 with admitted false, and true once admitted', async () => {
    await seed(tenantA({ credential: null }), { admitted: false });
    const accountId = await accountIdOf(TENANT);
    const state = (): Promise<Response> => worker.fetch(connectRequest('/connect/state'), envFor(accountId), CTX);

    const waiting = await state();
    expect(waiting.status).toBe(200);
    expect(await waiting.json()).toMatchObject({ admitted: false, connected: false });

    await new AdmissionRepository(db()).admit({ tenantId: TENANT, at: Date.now(), by: 'test' });

    const inside = await state();
    expect(inside.status).toBe(200);
    expect(await inside.json()).toMatchObject({ admitted: true, connected: false });
  });

  it('4: charges nothing: no usage row, no rate bucket, no render slot', async () => {
    await seed(tenantA(), { admitted: false });
    stubUpstream(() => {
      throw new Error('an unadmitted render reached an upstream');
    });

    const e = tenantEnv();
    const response = await runTool('zotero_pdf_pages', {}, TOKEN, e);
    await refusalOf(response);

    const usage = await db().prepare('SELECT weight FROM usage_daily WHERE tenant_id = ?').bind(TENANT).all();
    expect(usage.results).toEqual([]);
    const rate = await db().prepare('SELECT * FROM usage_rate WHERE tenant_id = ?').bind(TENANT).all();
    expect(rate.results).toEqual([]);

    // If the refused render had taken a slot, the fourth acquire below would be
    // refused; all four succeeding is the proof that it took none.
    const leases = await Promise.all([0, 1, 2, 3].map(() => acquireRender(e, TENANT)));
    expect(leases.every((lease) => lease !== null)).toBe(true);
    for (const lease of leases) if (lease !== null) await releaseRender(e, TENANT, lease);
  });

  it('6: a missing or unknown credential is still 401, and the admission refusal is not one', async () => {
    await seed(tenantA(), { admitted: false });

    const missing = await invoke(toolRequest('zotero_search', {}, null));
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'Unauthorized: send a valid bearer token' });

    const unknown = await invoke(toolRequest('zotero_search', {}, 'not-a-token'));
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'Unauthorized: send a valid bearer token' });

    // The distinction the two sides of this case pin: a real credential on an
    // unadmitted tenant is a 403 with a code, never the 401 above. Answering 401
    // here would read to a signed-in person as a broken login.
    const waiting = await invoke(toolRequest('zotero_search', {}, TOKEN));
    expect(waiting.status).toBe(403);
    expect(await waiting.json()).toMatchObject({ code: 'not_admitted' });
  });
});

describe('the operator command', () => {
  /** A read/write stub for the three statements `admit.mjs` sends. */
  function database(state: {
    accounts?: Record<string, unknown>[];
    tenant?: Record<string, unknown> | null;
    admission?: Record<string, unknown> | null;
    written?: Record<string, unknown>[];
  }) {
    return async (sql: string): Promise<Record<string, unknown>[]> => {
      if (sql.includes('INSERT INTO tenant_admissions')) {
        state.written = [{ tenant_id: 'acct_1', admitted_at: 1_000, admitted_by: 'ops' }];
        return [];
      }
      if (sql.includes('FROM accounts')) return state.accounts ?? [];
      if (sql.includes('FROM tenants WHERE id'))
        return state.tenant === undefined || state.tenant === null ? [] : [state.tenant];
      if (sql.includes('FROM tenant_admissions')) {
        if (state.written !== undefined) return state.written;
        return state.admission === undefined || state.admission === null ? [] : [state.admission];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    };
  }

  it('refuses an address no account has, naming nothing it cannot resolve', async () => {
    const result = await runAdmit({
      argv: ['--tenant', 'nobody@example.com'],
      env: { ADMIT_BY: 'ops' },
      runSql: database({}),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('no account has the email nobody@example.com');
  });

  it('refuses an ambiguous address with the candidate account ids', async () => {
    const result = await runAdmit({
      argv: ['--tenant', 'shared@example.com'],
      env: { ADMIT_BY: 'ops' },
      runSql: database({
        accounts: [
          { account_id: 4, email: 'shared@example.com', tenant_id: 'acct_4' },
          { account_id: 9, email: 'shared@example.com', tenant_id: 'acct_9' },
        ],
      }),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('names 2 accounts (ids 4, 9)');
  });

  it('admits one tenant and prints the disclosure exactly once', async () => {
    const result = await runAdmit({
      argv: ['--tenant', 'acct_1', '--note', 'beta invite'],
      env: { ADMIT_BY: 'ops' },
      now: () => 1_000,
      runSql: database({ tenant: { id: 'acct_1' } }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Tenant: acct_1');
    expect(result.stdout).toContain('Already admitted: no');
    expect(result.stdout.split(DISCLOSURE)).toHaveLength(2);
  });

  it('reports an existing admission as such and keeps it', async () => {
    const result = await runAdmit({
      argv: ['--tenant', 'acct_1'],
      env: { ADMIT_BY: 'ops' },
      runSql: database({ tenant: { id: 'acct_1' }, admission: { admitted_at: 1_000, admitted_by: 'earlier-ops' } }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Already admitted: yes');
    expect(result.stdout).toContain('earlier-ops');
  });
});
