import { env } from 'cloudflare:test';
import { AdmissionRepository, TenantsRepository } from '@zmcp/core';
import { clearLibraryCache } from '@zmcp/mcp-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import {
  db,
  resetSchema,
  runTool,
  seed,
  stubWorld,
  TEST_ENV,
  tenantA,
  toolOutcome,
  upstreamCalls,
} from './helpers/isolation';

/**
 * Issue #25: the audit records tenant-level actions and never library
 * contents. The first two tests are the actions that exist today, driven
 * through the real routes; the last is the negative test, a library read
 * through the tool path that must leave the audit completely empty.
 */

const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const SESSION = 'live-session-id-0000000000000000';
const ZOTERO_KEY = 'Zk9Qm2Xr7Lp4Vt8Nc3Hb6W';
const USER_ID = 12345;

interface AuditRow {
  tenant_id: string;
  actor_kind: string;
  actor_id: string | null;
  action: string;
  field: string;
  at: number;
}

async function auditRows(): Promise<AuditRow[]> {
  const result = await db()
    .prepare('SELECT tenant_id, actor_kind, actor_id, action, field, at FROM audit_events ORDER BY id')
    .all<AuditRow>();
  return result.results;
}

function envFor(accountId: number): Env {
  return {
    ...(env as unknown as Record<string, unknown>),
    AUTH: { validateConnectSession: async () => ({ accountId }) },
  } as unknown as Env;
}

function stubZotero(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/keys/current') {
        return Response.json({
          userID: USER_ID,
          username: 'Reader',
          access: { user: { library: true, write: false, files: true, notes: true } },
        });
      }
      if (url.pathname === `/users/${USER_ID}/groups`) return Response.json([]);
      throw new Error(`unexpected fetch: ${url.href}`);
    }),
  );
}

function connectPost(pathname: string, body?: unknown): Request {
  return new Request(new URL(pathname, RESOURCE), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `connect_session=${SESSION}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function newAccount(): Promise<number> {
  const created = await new TenantsRepository(db()).createAccount({
    authIssuer: 'https://accounts.google.com',
    authSubject: 'audit-test-subject',
  });
  await new AdmissionRepository(db()).admit({ tenantId: `acct_${created.id}`, at: Date.now(), by: 'test' });
  return created.id;
}

beforeEach(async () => {
  clearLibraryCache();
  await resetSchema();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('audit of tenant-level actions', () => {
  it('a connect through POST /connect/key writes exactly one account/connect row', async () => {
    stubZotero();
    const accountId = await newAccount();
    const before = Date.now();

    const response = await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);
    expect(response.status).toBe(200);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_kind: 'account',
      actor_id: String(accountId),
      action: 'connect',
      field: 'credential',
    });
    expect(rows[0]?.at).toBeGreaterThanOrEqual(before);
    expect(JSON.stringify(rows)).not.toContain(ZOTERO_KEY);
  });

  it('a second paste by the same signed-in account records credential_rotated, not connect', async () => {
    stubZotero();
    const accountId = await newAccount();

    const first = await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);
    expect(first.status).toBe(200);
    const second = await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);
    expect(second.status).toBe(200);

    const rows = await auditRows();
    expect(rows.map((row) => row.action)).toEqual(['connect', 'credential_rotated']);
    for (const row of rows) {
      expect(row).toMatchObject({
        actor_kind: 'account',
        actor_id: String(accountId),
        field: 'credential',
      });
      expect(Number.isInteger(row.at)).toBe(true);
    }
  });

  it('records credential_rotated when the row it replaces was revoked at the gate', async () => {
    stubZotero();
    const accountId = await newAccount();

    const first = await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);
    expect(first.status).toBe(200);
    // Zotero answered 401/403 to a request, so the gate marked the credential
    // revoked and kept the row. Replacing it is a rotation, not a first connect.
    await new TenantsRepository(db()).revokeCredential(`acct_${accountId}`);
    const second = await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);
    expect(second.status).toBe(200);

    expect((await auditRows()).map((row) => row.action)).toEqual(['connect', 'credential_rotated']);
  });

  it('a disconnect through POST /connect/disconnect writes one disconnect row', async () => {
    stubZotero();
    const accountId = await newAccount();
    await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);

    const response = await worker.fetch(connectPost('/connect/disconnect'), envFor(accountId), CTX);
    expect(response.status).toBe(200);

    const rows = await auditRows();
    expect(rows.map((row) => row.action)).toEqual(['connect', 'disconnect']);
    expect(rows[1]).toMatchObject({ actor_kind: 'account', actor_id: String(accountId), field: 'credential' });
  });

  it('an audit write failure is logged and does not change the customer response', async () => {
    stubZotero();
    const accountId = await newAccount();
    await db().prepare('DROP TABLE audit_events').run();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await worker.fetch(connectPost('/connect/key', { key: ZOTERO_KEY }), envFor(accountId), CTX);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connected: true });
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('NEGATIVE: a library read through the MCP tool path leaves audit_events empty', async () => {
    const tenant = tenantA();
    await seed(tenant);
    stubWorld([tenant], {
      library: () =>
        Response.json([
          {
            key: 'ITEM1',
            version: 1,
            data: { key: 'ITEM1', itemType: 'journalArticle', title: 'A Secret Title', date: '2020', creators: [] },
          },
        ]),
    });

    const response = await runTool('zotero_search', { query: 'secret' }, tenant.token);
    const outcome = await toolOutcome(response);
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toContain('A Secret Title');
    expect(upstreamCalls().length).toBeGreaterThan(0);

    expect(await auditRows()).toEqual([]);
  });
});
