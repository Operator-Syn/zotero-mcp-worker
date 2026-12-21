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
 * Beta admission, which used to be an allow-list (issue #30) and is now a record.
 *
 * The beta is open (Yashindo, 2026-12-21), so nothing is refused for not being on
 * a list: a tenant seen for the first time is written into `tenant_admissions`
 * and the request continues. These cases pin what replaced the gate — that a
 * tenant with no row is admitted and reaches a tool, that the row says
 * `open-beta`, that a key Zotero rejects admits nobody and creates no tenant,
 * that an operator's own admission is never relabelled, that no route answers
 * `403 not_admitted` any more, and that a missing or unknown credential is still
 * the `401` it was.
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

async function admissionRow(tenantId: string): Promise<{ admitted_by: string; note: string | null } | null> {
  return db()
    .prepare('SELECT admitted_by, note FROM tenant_admissions WHERE tenant_id = ?')
    .bind(tenantId)
    .first<{ admitted_by: string; note: string | null }>();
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

describe('a tenant nobody admitted', () => {
  it('is admitted on first sight and reaches a tool, with the row saying who let it in', async () => {
    await seed(tenantA(), { admitted: false });
    expect(await admissionRow(TENANT)).toBeNull();
    stubUpstream(() => Response.json([]));

    const search = await runTool('zotero_search', { q: 'attention' }, TOKEN);
    expect(search.status).toBe(200);
    expect(await bodyOf(search)).not.toHaveProperty('error');

    const row = await admissionRow(TENANT);
    expect(row?.admitted_by).toBe('open-beta');
    expect(row?.note).toContain('beta was open');
  });

  it('is admitted by its first key paste, and a key Zotero refuses admits nobody', async () => {
    const created = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: 'opened-beta',
    });
    const rowsFor = async (): Promise<number> => {
      const tenants = await db()
        .prepare('SELECT COUNT(*) AS count FROM tenants WHERE account_id = ?')
        .bind(created.id)
        .first<{ count: number }>();
      const admissions = await db()
        .prepare('SELECT COUNT(*) AS count FROM tenant_admissions WHERE tenant_id = ?')
        .bind(`acct_${created.id}`)
        .first<{ count: number }>();
      return (tenants?.count ?? -1) + (admissions?.count ?? -1);
    };

    // A body that is not a key never reaches Zotero, so nothing is created.
    stubUpstream(() => {
      throw new Error('a malformed key paste reached Zotero');
    });
    const refused = await worker.fetch(
      connectRequest('/connect/key', 'POST', { key: 'not a key' }),
      envFor(created.id),
      CTX,
    );
    expect(refused.status).toBe(400);
    expect(await rowsFor()).toBe(0);

    // The key a person actually pastes creates the tenant and the admission in
    // the same request, which is the pair that used to be refused apart.
    const fixture = tenantA();
    stubUpstream((call) => {
      if (call.url.pathname === '/keys/current') {
        return Response.json({
          userID: Number(fixture.zoteroUserId),
          username: fixture.username,
          access: fixture.access,
        });
      }
      return Response.json([]);
    });
    const accepted = await worker.fetch(
      connectRequest('/connect/key', 'POST', { key: 'ABCD1234EFGH5678IJKL' }),
      envFor(created.id),
      CTX,
    );
    expect(accepted.status).toBe(200);
    expect(await rowsFor()).toBe(2);
    expect((await admissionRow(`acct_${created.id}`))?.admitted_by).toBe('open-beta');
  });

  it('keeps an operator\u2019s own admission exactly as it was written', async () => {
    await seed(tenantA(), { admitted: false });
    await new AdmissionRepository(db()).admit({
      tenantId: TENANT,
      at: 1_700_000_000_000,
      by: 'operator',
      note: 'invited by hand',
    });
    stubUpstream(() => Response.json([]));

    const search = await runTool('zotero_search', {}, TOKEN);
    expect(search.status).toBe(200);

    const row = await db()
      .prepare('SELECT admitted_at, admitted_by, note FROM tenant_admissions WHERE tenant_id = ?')
      .bind(TENANT)
      .first<{ admitted_at: number; admitted_by: string; note: string | null }>();
    expect(row).toEqual({ admitted_at: 1_700_000_000_000, admitted_by: 'operator', note: 'invited by hand' });
  });

  it('gets no waiting state: /connect/state answers without an `admitted` claim, and the routes work', async () => {
    await seed(tenantA({ credential: null }), { admitted: false });
    const accountId = await accountIdOf(TENANT);
    stubUpstream(() => Response.json([]));

    const state = await worker.fetch(connectRequest('/connect/state'), envFor(accountId), CTX);
    expect(state.status).toBe(200);
    const body = (await state.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ connected: false });
    expect(body).not.toHaveProperty('admitted');

    // And the routes a waiting account used to be turned away from answer their
    // own way — a bad amount is the amount's 422, an unconnected meter its own
    // 404 — instead of the retired `403 not_admitted`.
    const replies = [
      await worker.fetch(connectRequest('/connect/donate', 'POST', { amount: 'not-money' }), envFor(accountId), CTX),
      await worker.fetch(connectRequest('/connect/usage'), envFor(accountId), CTX),
      await worker.fetch(connectRequest('/connect/tokens/create', 'POST', { label: 'agent' }), envFor(accountId), CTX),
    ];
    const statuses = replies.map((reply) => reply.status);
    expect(statuses).not.toContain(403);
    for (const reply of replies) {
      expect(JSON.stringify(await reply.clone().json())).not.toContain('not_admitted');
    }
  });

  it('6: a missing or unknown credential is still 401', async () => {
    await seed(tenantA(), { admitted: false });

    const missing = await invoke(toolRequest('zotero_search', {}, null));
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'Unauthorized: send a valid bearer token' });

    const unknown = await invoke(toolRequest('zotero_search', {}, 'not-a-token'));
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'Unauthorized: send a valid bearer token' });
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
