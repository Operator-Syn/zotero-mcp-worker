import { TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import {
  db,
  type Fixture,
  OPERATOR_TOKEN,
  refusalText,
  resetCalls,
  resetSchema,
  seed,
  sha256Hex,
  stubWorld,
  TEST_ENV,
  tenantA,
  tenantEnv,
  toolText,
  upstreamCalls,
  zoteroCalls,
} from './helpers/isolation';

/**
 * Slice m2-resource-server: the MCP Worker as an OAuth protected resource.
 *
 * `apps/auth` is stubbed at its RPC surface (`AUTH.validateToken`); no real
 * authorization Worker runs. The first three cases are the discovery surface,
 * the rest prove that a validated token resolves to an existing tenant, that a
 * scope and the tenant's own opt-in are separate gates, and that neither
 * changes the hand-provisioned tenant-token path (`gate.test.ts` and
 * `isolation/` run that path unchanged).
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
/** The deployment's own values: the tests must not invent a second resource. */
const RESOURCE = String(TEST_ENV.MCP_RESOURCE);
const ISSUER = String(TEST_ENV.AUTH_ISSUER);
const METADATA = `${new URL(RESOURCE).origin}/.well-known/oauth-protected-resource${new URL(RESOURCE).pathname}`;

interface StubValidation {
  props: { accountId: number };
  audience: string;
  scope?: string[];
  userId?: string;
}

/** Replace the Service Binding with a stub that answers exactly what a test decides. */
function withAuth(validate: (resource: string, token: string) => StubValidation | null): Env {
  return {
    ...tenantEnv(),
    AUTH: { validateToken: async (resource: string, token: string) => validate(resource, token) },
  } as unknown as Env;
}

/** The issuer's wire shape: `<numeric userId>:<grantId>:<secret>`. */
function token(subject: number, label = 'read'): string {
  return `${subject}:grant${label}:secret${label}`;
}

function mcpRequest(method: string, params: Record<string, unknown> = {}, bearer: string | null = null): Request {
  return new Request(RESOURCE, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

function toolRequest(name: string, args: Record<string, unknown>, bearer: string): Request {
  return mcpRequest('tools/call', { name, arguments: args }, bearer);
}

async function accountIdOf(tenantId: string): Promise<number> {
  const row = await db()
    .prepare('SELECT account_id FROM tenants WHERE id = ?')
    .bind(tenantId)
    .first<{ account_id: number }>();
  if (row === null) throw new Error(`no tenant ${tenantId}`);
  return row.account_id;
}

async function tenantCount(): Promise<number> {
  const row = await db().prepare('SELECT COUNT(*) AS count FROM tenants').first<{ count: number }>();
  return row?.count ?? 0;
}

/** A world that answers a top-level item search with an empty library. */
function stubReadOnlyLibrary(a: Fixture): void {
  stubWorld([a], {
    library: (call) =>
      call.url.pathname.endsWith('/items/top') ? Response.json([], { headers: { 'Total-Results': '0' } }) : undefined,
  });
}

beforeEach(async () => {
  await resetSchema();
  resetCalls();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('discovery and the challenge', () => {
  it('1: a request with no Authorization is 401 and names the path-suffixed metadata URL', async () => {
    const response = await worker.fetch(mcpRequest('tools/list'), tenantEnv(), CTX);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${METADATA}"`);
  });

  it('2: publishes the protected-resource metadata at the suffixed URL', async () => {
    const response = await worker.fetch(new Request(METADATA), tenantEnv(), CTX);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe(RESOURCE);
    expect(body.authorization_servers).toEqual([ISSUER]);
  });

  it('3: the bare protected-resource metadata path is 404', async () => {
    const bare = new URL(METADATA);
    bare.pathname = '/.well-known/oauth-protected-resource';

    const response = await worker.fetch(new Request(bare), tenantEnv(), CTX);

    expect(response.status).toBe(404);
  });
});

describe('a validated OAuth token', () => {
  it('4: reaches a read tool and the tool sees that tenant', async () => {
    const a = tenantA();
    await seed(a);
    const accountId = await accountIdOf(a.id);
    stubReadOnlyLibrary(a);

    const response = await worker.fetch(
      toolRequest('zotero_search', {}, token(accountId)),
      withAuth(() => ({ props: { accountId }, audience: RESOURCE, scope: ['zotero.read'], userId: String(accountId) })),
      CTX,
    );

    expect(response.status).toBe(200);
    expect(await toolText(response)).toContain('No items matched');
    expect(new Set(zoteroCalls().map((call) => call.key))).toEqual(new Set([a.key]));
  });

  it('5: a subject with no tenant is 401 and creates no tenant', async () => {
    const account = await new TenantsRepository(db()).createAccount({
      authIssuer: 'https://accounts.google.com',
      authSubject: 'signed-in-without-a-tenant',
    });
    const before = await tenantCount();

    const response = await worker.fetch(
      mcpRequest('tools/list', {}, token(account.id)),
      withAuth(() => ({
        props: { accountId: account.id },
        audience: RESOURCE,
        scope: ['zotero.read'],
        userId: String(account.id),
      })),
      CTX,
    );

    expect(response.status).toBe(401);
    expect(await tenantCount()).toBe(before);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('6: a token validated for another resource is 401 even for a real tenant', async () => {
    const a = tenantA();
    await seed(a);
    const accountId = await accountIdOf(a.id);
    stubReadOnlyLibrary(a);

    const response = await worker.fetch(
      toolRequest('zotero_search', {}, token(accountId, 'other')),
      withAuth(() => ({
        props: { accountId },
        audience: 'https://other.example.invalid/mcp',
        scope: ['zotero.read'],
        userId: String(accountId),
      })),
      CTX,
    );

    expect(response.status).toBe(401);
    expect(zoteroCalls()).toHaveLength(0);
  });
});

describe('scopes, and the tenant policy underneath them', () => {
  it('7: a zotero.read-only token calling a write tool is 403 with the scope challenge', async () => {
    const a = tenantA({ writesOptIn: true });
    await seed(a);
    const accountId = await accountIdOf(a.id);
    // Installed so a run that skipped the scope check would reach the handler
    // and answer 200, rather than failing on an unstubbed upstream call.
    stubReadOnlyLibrary(a);

    const response = await worker.fetch(
      toolRequest('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'not-the-keys' }, token(accountId)),
      withAuth(() => ({ props: { accountId }, audience: RESOURCE, scope: ['zotero.read'], userId: String(accountId) })),
      CTX,
    );

    expect(response.status).toBe(403);
    const challenge = response.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="zotero.write"');
    expect(challenge).toContain(`resource_metadata="${METADATA}"`);
    expect(upstreamCalls()).toHaveLength(0);
  });

  it('8: a zotero.write token for a tenant that never opted in is refused by the opt-in gate', async () => {
    const a = tenantA({ writesOptIn: false });
    await seed(a);
    const accountId = await accountIdOf(a.id);

    const response = await worker.fetch(
      toolRequest('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'not-the-keys' }, token(accountId, 'write')),
      withAuth(() => ({
        props: { accountId },
        audience: RESOURCE,
        scope: ['zotero.write'],
        userId: String(accountId),
      })),
      CTX,
    );

    // The scope check passed, so the refusal is the tenant's: the opt-in body
    // and no scope challenge. A 403 alone would not prove which gate fired.
    expect(response.status).toBe(403);
    expect(await refusalText(response)).toBe('Write refused: writes are not enabled for this account.');
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(upstreamCalls()).toHaveLength(0);
  });
});

/**
 * Issue #69. The two tools that store a copy of a PDF in the server's bucket carry `readOnlyHint: false` for the host,
 * and a gate that took that hint for "writes Zotero" refused them for every ordinary account (a read-only ChatGPT
 * connection saw 403 and "your connection has expired"). They change nothing in Zotero, so they take the read scope and
 * no opt-in. Each case runs the real gate with the real handler behind it; the argument is deliberately incomplete, so
 * a request that gets through the gate ends in the tool's own 200 answer and never in a 403.
 */
describe('the copy tools are reads for the gate', () => {
  for (const name of ['zotero_download_pdf', 'zotero_pdf_pages']) {
    it(`${name}: a zotero.read token for an account that never opted in reaches the tool`, async () => {
      const a = tenantA({ writesOptIn: false });
      await seed(a);
      const accountId = await accountIdOf(a.id);
      stubReadOnlyLibrary(a);

      const response = await worker.fetch(
        toolRequest(name, {}, token(accountId)),
        withAuth(() => ({
          props: { accountId },
          audience: RESOURCE,
          scope: ['zotero.read'],
          userId: String(accountId),
        })),
        CTX,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(await toolText(response)).toContain('attachmentKey');
    });
  }

  it('a real write tool is still refused for the scope, and for the opt-in, beside them', async () => {
    const a = tenantA({ writesOptIn: false });
    await seed(a);
    const accountId = await accountIdOf(a.id);
    stubReadOnlyLibrary(a);

    const scope = await worker.fetch(
      toolRequest('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'x' }, token(accountId)),
      withAuth(() => ({ props: { accountId }, audience: RESOURCE, scope: ['zotero.read'], userId: String(accountId) })),
      CTX,
    );
    expect(scope.status).toBe(403);
    expect(scope.headers.get('www-authenticate') ?? '').toContain('error="insufficient_scope"');

    const optIn = await worker.fetch(
      toolRequest('zotero_delete_item', { keys: ['AAAA1111'], confirm: 'x' }, token(accountId, 'write')),
      withAuth(() => ({
        props: { accountId },
        audience: RESOURCE,
        scope: ['zotero.write'],
        userId: String(accountId),
      })),
      CTX,
    );
    expect(optIn.status).toBe(403);
    expect(await refusalText(optIn)).toBe('Write refused: writes are not enabled for this account.');
  });

  it('a read-only tenant, not just an unopted one, can still read a paper', async () => {
    const a = tenantA({ writesOptIn: true });
    await seed(a);
    await db().prepare("UPDATE tenants SET status = 'read_only' WHERE id = ?").bind(a.id).run();
    const accountId = await accountIdOf(a.id);
    stubReadOnlyLibrary(a);

    const response = await worker.fetch(
      toolRequest('zotero_download_pdf', {}, token(accountId)),
      withAuth(() => ({ props: { accountId }, audience: RESOURCE, scope: ['zotero.read'], userId: String(accountId) })),
      CTX,
    );

    expect(response.status).toBe(200);
  });
});

/**
 * Review r1 findings M1 and M2. Every legacy-path test in `gate.test.ts` uses a
 * non-canonical origin, so production's origin — the canonical one — took the new
 * routing branch with nothing exercising the fall-through. These cases sit at the
 * canonical origin on purpose: they are the only ones that prove a hand-provisioned
 * credential still reaches the tenant path there, and that `AUTH` is never asked.
 */
describe('the hand-provisioned paths at the canonical origin', () => {
  it('10: a tenant token takes the legacy path and never asks AUTH', async () => {
    const a = tenantA();
    await seed(a);
    const secret = 'tenant-a-token';
    await new TenantsRepository(db()).createTenantToken({ tenantId: a.id, tokenHash: await sha256Hex(secret) });
    stubReadOnlyLibrary(a);

    let asked = 0;
    const response = await worker.fetch(
      toolRequest('zotero_search', {}, secret),
      withAuth(() => {
        asked += 1;
        throw new Error('AUTH must not be consulted for a tenant token');
      }),
      CTX,
    );

    expect(response.status).toBe(200);
    expect(await toolText(response)).toContain('No items matched');
    expect(asked).toBe(0);
    expect(new Set(zoteroCalls().map((call) => call.key))).toEqual(new Set([a.key]));
  });

  it('11: the operator token takes the legacy path in off mode and never asks AUTH', async () => {
    let asked = 0;
    const env = {
      ...TEST_ENV,
      AUTH: {
        validateToken: async () => {
          asked += 1;
          throw new Error('AUTH must not be consulted for the operator token');
        },
      },
    } as unknown as Env;

    const response = await worker.fetch(mcpRequest('tools/list', {}, OPERATOR_TOKEN), env, CTX);

    expect(response.status).toBe(200);
    expect(asked).toBe(0);
  });

  it('12: asks AUTH about the deployment resource, never the issuer', async () => {
    const a = tenantA();
    await seed(a);
    const accountId = await accountIdOf(a.id);
    stubReadOnlyLibrary(a);

    const seen: string[] = [];
    const response = await worker.fetch(
      toolRequest('zotero_search', {}, token(accountId)),
      withAuth((resource) => {
        seen.push(resource);
        return { props: { accountId }, audience: RESOURCE, scope: ['zotero.read'], userId: String(accountId) };
      }),
      CTX,
    );

    expect(response.status).toBe(200);
    expect(seen).toEqual([RESOURCE]);
    expect(seen).not.toContain(ISSUER);
  });
});

describe('tenancy off', () => {
  it('13: an OAuth-shaped bearer is not validated and does not 500', async () => {
    let asked = 0;
    const env = {
      ...TEST_ENV,
      TENANCY_MODE: 'off',
      AUTH: {
        validateToken: async () => {
          asked += 1;
          throw new Error('AUTH must not be consulted while tenancy is off');
        },
      },
    } as unknown as Env;

    const response = await worker.fetch(mcpRequest('tools/list', {}, '42:grantabc:secretz'), env, CTX);

    // Refused by the deployment's own credential check, not by a missing keyring:
    // routing an OAuth bearer here without a tenant to resolve would answer 500.
    expect(response.status).toBe(401);
    expect(asked).toBe(0);
  });
});
