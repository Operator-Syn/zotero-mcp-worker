import { env } from 'cloudflare:test';
import {
  AdmissionRepository,
  BOOST_MULTIPLIER,
  encryptKey,
  type MasterKeyring,
  RATE_BURST,
  type TenantStatus,
  TenantsRepository,
  USAGE_DAILY_CAP,
  USAGE_RENDER_WEIGHT,
} from '@zmcp/core';
import {
  ANNOTATION_SCAN_PAGES,
  ATTACHMENT_LOOKUPS,
  clearLibraryCache,
  FLAG_SEARCH_PAGES,
  MAX_BATCH,
  NOTE_SCAN_PAGES,
  TAG_RESOLVE_CALLS,
} from '@zmcp/mcp-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0002 from '../../../packages/core/migrations/0002_tenant_tokens.sql?raw';
import migration0003 from '../../../packages/core/migrations/0003_tenant_boost.sql?raw';
import migration0006 from '../../../packages/core/migrations/0006_usage_rate.sql?raw';
import migration0010 from '../../../packages/core/migrations/0010_access_tokens.sql?raw';
import migration0013 from '../../../packages/core/migrations/0013_admissions.sql?raw';
import worker from '../src/index';
import { hostedPacingNote } from '../src/pacing';
import { authorizeTenantRequest } from '../src/principal';

/**
 * Slice m1-tenant-gate: the request gate.
 *
 * Every test names the leak it would miss. The cases, in the order the brief
 * lists them: tenancy off is today's behaviour; a valid principal reaches a
 * tool with its own credential; suspended, read-only, not-opted-in, revoked and
 * credential-less tenants are refused before dispatch; an unknown tenant and a
 * suspended one are indistinguishable; the deployment token authenticates
 * nothing; `/health` carries no tenant state; and every refusal sends zero
 * Zotero requests. `read_only` is proved in both directions: a read works and a
 * write does not, in the same tenant, in the same file.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const db = env.DB as D1Database;
const OWN = '111';
const TENANT_A = 'tenant-a';
const TOKEN_A = 'tenant-a-token';
const OPERATOR_TOKEN = String((env as unknown as Env).MCP_AUTH_TOKEN);

/** 32 bytes, the AES-256 size `crypto.ts` requires. */
const KEYRING_BYTES = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const KEYRING: MasterKeyring = { 1: KEYRING_BYTES };
/** The same secret as the Worker's `ZOTERO_KEYRING` secret: version -> base64. */
const KEYRING_JSON = JSON.stringify({ 1: btoa(String.fromCharCode(...KEYRING_BYTES)) });

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

let calls: Call[] = [];

function stubFetch(handler: (call: Call) => Response): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? 'GET',
        url: new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url),
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return handler(call);
    }),
  );
}

/** A store that answers the gate's metadata fetch and nothing else. */
function stubMetadataOnly(): void {
  stubFetch((call) => {
    if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
    if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
    throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
  });
}

const KEY_BODY = {
  userID: Number(OWN),
  username: 'tenant-a',
  access: { user: { library: true, write: true } },
};

function tenancyEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...(env as unknown as Env),
    TENANCY_MODE: 'on',
    ZOTERO_KEYRING: KEYRING_JSON,
    ...overrides,
  } as unknown as Env;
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

/** D1 survives between tests in this runtime, so every test starts from no schema. */
async function resetSchema(): Promise<void> {
  await db.batch([
    db.prepare('DROP TABLE IF EXISTS tenant_admissions'),
    db.prepare('DROP TABLE IF EXISTS usage_rate'),
    db.prepare('DROP TABLE IF EXISTS tenant_tokens'),
    db.prepare('DROP TABLE IF EXISTS usage_daily'),
    db.prepare('DROP TABLE IF EXISTS zotero_credentials'),
    db.prepare('DROP TABLE IF EXISTS tenants'),
    db.prepare('DROP TABLE IF EXISTS accounts'),
  ]);
  await db.batch(
    [
      ...statements(migration0001),
      ...statements(migration0003),
      ...statements(migration0002),
      ...statements(migration0010),
      ...statements(migration0006),
      ...statements(migration0013),
    ].map((sql) => db.prepare(sql)),
  );
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface SeedOptions {
  tenantId?: string;
  /** Default true: a fixture describes a tenant the operator already let in. */
  admitted?: boolean;
  status?: TenantStatus;
  writesOptIn?: boolean;
  token?: string | null;
  /** `plain` stores a credential that decrypts; `bogus` stores one that cannot. */
  credential?: 'plain' | 'bogus' | null;
  revoked?: boolean;
}

async function seedTenant(options: SeedOptions = {}): Promise<string> {
  const id = options.tenantId ?? TENANT_A;
  const repo = new TenantsRepository(db);
  const account = await repo.createAccount({ authIssuer: 'https://auth.example', authSubject: `subject-${id}` });
  await repo.createTenant({
    id,
    accountId: account.id,
    status: options.status ?? 'active',
    writesOptIn: options.writesOptIn ?? false,
  });
  if (options.admitted !== false) {
    await new AdmissionRepository(db).admit({ tenantId: id, at: Date.now(), by: 'test' });
  }
  const token = options.token === undefined ? TOKEN_A : options.token;
  if (token !== null) {
    await repo.createTenantToken({ tenantId: id, tokenHash: await sha256Hex(token) });
  }
  if (options.credential === 'plain') {
    const encrypted = await encryptKey({
      plaintext: `${id}-zotero-key`,
      tenantId: id,
      keyVersion: 1,
      masterKeys: KEYRING,
    });
    await repo.createCredential({
      tenantId: id,
      zoteroUserId: OWN,
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      keyVersion: encrypted.keyVersion,
    });
  }
  if (options.credential === 'bogus') {
    await repo.createCredential({
      tenantId: id,
      zoteroUserId: OWN,
      ciphertext: btoa('this is not a valid AES-GCM ciphertext, only a row'),
      iv: btoa('0123456789ab'),
      keyVersion: 1,
    });
  }
  if (options.revoked === true) await repo.revokeCredential(id);
  return id;
}

function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
  token: string | null = TOKEN_A,
  headers: Record<string, string> = {},
): Request {
  return new Request('https://example.com/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

const toolCall = (name: string, args: Record<string, unknown> = {}, token: string | null = TOKEN_A) =>
  mcpRequest('tools/call', { name, arguments: args }, token);

interface ResponseBody {
  /** A tool result: the gate never fabricates one. */
  result?: { isError?: boolean; content?: { type: string; text?: string }[] };
  /** A gate refusal is `{error: string}`; JSON-RPC errors carry an object. */
  error?: string | { code: number; message: string };
}

async function bodyOf(response: Response): Promise<ResponseBody> {
  return (await response.json()) as ResponseBody;
}

async function errorText(response: Response): Promise<string> {
  const { error } = await bodyOf(response);
  return typeof error === 'string' ? error : (error?.message ?? '');
}

async function resultText(response: Response): Promise<string> {
  const body = await bodyOf(response);
  return body.result?.content?.[0]?.text ?? '';
}

const run = (request: Request, e: Env = tenancyEnv()) => worker.fetch(request, e, CTX);

beforeEach(async () => {
  clearLibraryCache();
  calls = [];
  await resetSchema();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('tenancy off', () => {
  it('keeps the deployment token as the only credential', async () => {
    stubMetadataOnly();
    const withToken = await run(mcpRequest('tools/list', {}, OPERATOR_TOKEN), {
      ...env,
      TENANCY_MODE: 'off',
    } as unknown as Env);
    const withoutToken = await run(mcpRequest('tools/list', {}, null), {
      ...env,
      TENANCY_MODE: 'off',
    } as unknown as Env);

    expect(withToken.status).toBe(200);
    expect(withoutToken.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe('tenancy on: a valid principal', () => {
  it('reaches the tool handler with the credential of its own tenant', async () => {
    await seedTenant({ credential: 'plain' });
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
      if (call.url.pathname === `/users/${OWN}/items/top`)
        return Response.json([], { headers: { 'Total-Results': '0' } });
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const response = await run(toolCall('zotero_search', {}));
    expect(response.status).toBe(200);
    expect(await resultText(response)).toContain('No items matched');

    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/keys/current',
      `/users/${OWN}/groups`,
      `/users/${OWN}/items/top`,
    ]);
    for (const call of calls) expect(call.headers.get('Zotero-API-Key')).toBe(`${TENANT_A}-zotero-key`);
    for (const call of calls) {
      const key = call.headers.get('Zotero-API-Key');
      expect(key).not.toBe(String((env as unknown as Env).ZOTERO_API_KEY));
      expect(key).not.toBe(OPERATOR_TOKEN);
    }
  });

  it('carries the deployment write concurrency on the access it builds', async () => {
    await seedTenant({ credential: 'plain' });
    stubMetadataOnly();

    const configured = await authorizeTenantRequest(
      toolCall('zotero_search', {}),
      tenancyEnv({ ZOTERO_MAX_CONCURRENCY: '3' }),
    );
    const garbage = await authorizeTenantRequest(
      toolCall('zotero_search', {}),
      tenancyEnv({ ZOTERO_MAX_CONCURRENCY: 'not-a-number' }),
    );

    expect(configured.ok).toBe(true);
    expect(garbage.ok).toBe(true);
    if (configured.ok && garbage.ok) {
      // F8: omitting this silently yields 6 instead of the deployment's value.
      expect(configured.access.writeConcurrency).toBe(3);
      expect(garbage.access.writeConcurrency).toBe(6);
    }
  });

  it('states the tenant write opt-in on the access explicitly, in both directions', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: false });
    await seedTenant({ tenantId: 'tenant-b', token: 'tenant-b-token', credential: 'plain', writesOptIn: true });
    stubMetadataOnly();

    // A read is allowed for both, so the access each tenant gets back is
    // observable: omission would let a gate-bypassing caller write by default.
    const unopted = await authorizeTenantRequest(toolCall('zotero_search', {}), tenancyEnv());
    const opted = await authorizeTenantRequest(toolCall('zotero_search', {}, 'tenant-b-token'), tenancyEnv());

    expect(unopted.ok).toBe(true);
    expect(opted.ok).toBe(true);
    if (unopted.ok) expect(unopted.access).toHaveProperty('writesOptIn', false);
    if (opted.ok) expect(opted.access).toHaveProperty('writesOptIn', true);
  });
});

describe('refusals before dispatch', () => {
  it('refuses a suspended tenant before anything is decrypted or sent', async () => {
    await seedTenant({ status: 'suspended', credential: 'bogus' });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}));

    // 401, not the 403 a credential failure produces: the status check runs
    // before the credential row is touched, so the bogus ciphertext is never
    // presented to the key.
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('allows a read and refuses a write for the same read_only tenant', async () => {
    await seedTenant({ status: 'read_only', credential: 'plain' });
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
      if (call.url.pathname === `/users/${OWN}/items/top`)
        return Response.json([], { headers: { 'Total-Results': '0' } });
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const read = await run(toolCall('zotero_search', {}));
    expect(read.status).toBe(200);
    expect(await resultText(read)).toContain('No items matched');

    // A refused write must not even refresh the metadata: the cache is cleared
    // so a gate that fetched reach before checking the policy would show up.
    clearLibraryCache();
    calls = [];
    const write = await run(toolCall('zotero_create_item', { items: [{ itemType: 'book', title: 'T' }] }));

    expect(write.status).toBe(403);
    expect(await errorText(write)).toContain('read-only');
    expect(calls).toHaveLength(0);
  });

  it('refuses a write from an active tenant that has not opted in', async () => {
    await seedTenant({ status: 'active', writesOptIn: false, credential: 'plain' });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const response = await run(toolCall('zotero_create_item', { items: [{ itemType: 'book', title: 'T' }] }));

    expect(response.status).toBe(403);
    expect(await errorText(response)).toContain('writes are not enabled');
    expect(calls).toHaveLength(0);
  });

  it('refuses a tenant whose credential row is revoked', async () => {
    await seedTenant({ credential: 'plain', revoked: true });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}));

    expect(response.status).toBe(403);
    expect(await errorText(response)).toBe('No Zotero key is linked to this account.');
    expect(calls).toHaveLength(0);
  });

  it('refuses a tenant with no credential row, with the same answer as a revoked one', async () => {
    await seedTenant({ credential: null });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}));

    expect(response.status).toBe(403);
    expect(await errorText(response)).toBe('No Zotero key is linked to this account.');
    expect(calls).toHaveLength(0);
  });

  it('refuses a credential row that does not decrypt', async () => {
    await seedTenant({ credential: 'bogus' });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}));

    expect(response.status).toBe(403);
    expect(await errorText(response)).toBe('No Zotero key is linked to this account.');
    expect(calls).toHaveLength(0);
  });

  it('cannot tell an unknown token from a suspended tenant', async () => {
    await seedTenant({ tenantId: 'tenant-suspended', status: 'suspended', token: 'suspended-token' });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const unknown = await run(toolCall('zotero_search', {}, 'no-such-token'));
    const suspended = await run(toolCall('zotero_search', {}, 'suspended-token'));

    expect(unknown.status).toBe(401);
    expect(suspended.status).toBe(401);
    expect(unknown.headers.get('WWW-Authenticate')).toBe(suspended.headers.get('WWW-Authenticate'));
    expect(await unknown.text()).toBe(await suspended.text());
    expect(calls).toHaveLength(0);
  });

  it('does not accept the deployment token once tenancy is on', async () => {
    await seedTenant({ credential: 'plain' });
    stubFetch(() => {
      throw new Error('a refusal must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}, OPERATOR_TOKEN));

    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe('/health under tenancy', () => {
  it('exposes no tenant state, with or without a credential', async () => {
    await seedTenant({ credential: 'plain' });
    stubMetadataOnly();

    const anonymous = await run(new Request('https://example.com/health'));
    const withTenant = await run(
      new Request('https://example.com/health', { headers: { Authorization: `Bearer ${TOKEN_A}` } }),
    );
    const withOperator = await run(
      new Request('https://example.com/health', { headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` } }),
    );

    for (const response of [anonymous, withTenant, withOperator]) {
      expect(response.status).toBe(200);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(['ok', 'service', 'tools']);
      expect(payload).not.toHaveProperty('library');
      expect(JSON.stringify(payload)).not.toContain(TENANT_A);
      expect(JSON.stringify(payload)).not.toContain(TOKEN_A);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('daily caps', () => {
  it('refuses a read at the read cap with 429 and the next boundary, without calling Zotero', async () => {
    await seedTenant({ credential: 'plain' });
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(now);
    const repo = new TenantsRepository(db);
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP, now);
    stubFetch(() => {
      throw new Error('a capped call must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}));

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('86400');
    const body = (await response.json()) as { error?: string; resetAt?: string };
    expect(body.resetAt).toBe('2026-12-21T00:00:00.000Z');
    expect(body.error).toContain('resets at 2026-12-21T00:00:00.000Z');
    expect(await repo.getUsage(TENANT_A, now)).toBe(USAGE_DAILY_CAP);
    expect(calls).toHaveLength(0);
  });

  it('charges a render at the render weight and refuses it before either upstream', async () => {
    // The render tool is a copy (it writes R2, not Zotero), so the tenant must
    // also pass the write opt-in before the cap is reached.
    await seedTenant({ credential: 'plain', writesOptIn: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(now);
    const repo = new TenantsRepository(db);
    // 10,000 read-equivalents at 20 each: 500 renders, the approved ceiling.
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP, now, 'render');
    stubFetch(() => {
      throw new Error('a capped render must not reach Zotero or the renderer');
    });

    const response = await run(toolCall('zotero_pdf_pages', { attachmentKey: 'AAAA' }));

    expect(response.status).toBe(429);
    expect(calls).toHaveLength(0);
    expect(await repo.getUsage(TENANT_A, now, 'render')).toBe(USAGE_DAILY_CAP);
  });

  it('does not cap the deployment credential path, which names no tenant', async () => {
    // A tenant sits at its ceiling; the operator's shared token is not that tenant.
    await seedTenant();
    await new TenantsRepository(db).incrementUsage(TENANT_A, USAGE_DAILY_CAP, new Date());
    stubFetch((call) => {
      if (call.url.pathname === '/groups/6767052/items/top') {
        return Response.json([], { headers: { 'Total-Results': '0' } });
      }
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const response = await run(mcpRequest('tools/call', { name: 'zotero_search', arguments: {} }, OPERATOR_TOKEN), {
      ...(env as unknown as Env),
      TENANCY_MODE: 'off',
    } as unknown as Env);

    expect(response.status).toBe(200);
    expect(await resultText(response)).toContain('No items matched');
  });
});

/**
 * Issue #7: the bucket that asks how fast a tenant may spend, checked before
 * the daily charge so a burst stops without spending a day's budget.
 */
describe('the donation boost at the gate', () => {
  it('admits a boosted tenant past the base cap and refuses it at the doubled one; an unboosted tenant stops at the base', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(now);
    const repo = new TenantsRepository(db);
    const doubled = USAGE_DAILY_CAP * BOOST_MULTIPLIER;

    await seedTenant({ credential: 'plain' });
    await repo.recordBoost(TENANT_A, now);
    // Past the old ceiling, one read short of the doubled one.
    await repo.incrementUsage(TENANT_A, doubled - 1, now);
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
      if (call.url.pathname === `/users/${OWN}/items/top`)
        return Response.json([], { headers: { 'Total-Results': '0' } });
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const admitted = await run(toolCall('zotero_search', {}));
    expect(admitted.status).toBe(200);
    expect(await repo.getUsage(TENANT_A, now)).toBe(doubled);

    const refused = await run(toolCall('zotero_search', {}));
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as { code?: string; resetAt?: string };
    expect(body.code).toBe('daily_cap');
    expect(body.resetAt).toBe('2026-12-21T00:00:00.000Z');
    expect(await repo.getUsage(TENANT_A, now)).toBe(doubled);

    // The same position without a donation: refused at the base cap.
    await seedTenant({ tenantId: 'tenant-b', token: 'tenant-b-token', credential: 'plain' });
    await repo.incrementUsage('tenant-b', USAGE_DAILY_CAP, now);
    const base = await run(toolCall('zotero_search', {}, 'tenant-b-token'));
    expect(base.status).toBe(429);
    expect(((await base.json()) as { code?: string }).code).toBe('daily_cap');
  });
});

describe('rate limits', () => {
  /** A bucket already spent, at `now` — the shortcut `incrementUsage` gives the cap tests. */
  async function drainBucket(tenantId: string, now: Date): Promise<void> {
    await db
      .prepare(
        'INSERT INTO usage_rate (tenant_id, tokens, updated_at) VALUES (?, 0, ?) ' +
          'ON CONFLICT (tenant_id) DO UPDATE SET tokens = 0, updated_at = excluded.updated_at',
      )
      .bind(tenantId, now.getTime())
      .run();
  }

  /** A fixed clock, so "one second later" is exact rather than fast. */
  function clockAtNoon(): Date {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(now);
    return now;
  }

  it('refuses a burst with 429, the real wait, and no Zotero call', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    await drainBucket(TENANT_A, now);
    stubFetch(() => {
      throw new Error('a paced call must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}));

    expect(response.status).toBe(429);
    // One read-equivalent short, at one token per second.
    expect(response.headers.get('Retry-After')).toBe('1');
    const body = (await response.json()) as { code?: string; retryAfterSeconds?: number; error?: string };
    expect(body.code).toBe('rate_limit');
    expect(body.retryAfterSeconds).toBe(1);
    expect(body.error).toContain('burst limit');
    expect(calls).toHaveLength(0);
  });

  it('spends no daily budget on a request it paces away', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    await drainBucket(TENANT_A, now);
    stubFetch(() => {
      throw new Error('a paced call must not reach Zotero');
    });

    await run(toolCall('zotero_search', {}));

    // The reason pacing sits before the cap: a burst must not burn the day's allowance.
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now)).toBe(0);
  });

  it('paces a render at its own weight', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    await drainBucket(TENANT_A, now);
    stubFetch(() => {
      throw new Error('a paced render must not reach Zotero or the renderer');
    });

    const response = await run(toolCall('zotero_pdf_pages', { attachmentKey: 'AAAA' }));

    expect(response.status).toBe(429);
    const body = (await response.json()) as { code?: string; retryAfterSeconds?: number };
    expect(body.code).toBe('rate_limit');
    // A render costs 20 read-equivalents, so an empty bucket waits twenty seconds.
    expect(body.retryAfterSeconds).toBe(20);
    expect(calls).toHaveLength(0);
  });

  it('does not pace the deployment credential path, which names no tenant', async () => {
    await seedTenant();
    await drainBucket(TENANT_A, new Date());
    stubFetch((call) => {
      if (call.url.pathname === '/groups/6767052/items/top') {
        return Response.json([], { headers: { 'Total-Results': '0' } });
      }
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const response = await run(mcpRequest('tools/call', { name: 'zotero_search', arguments: {} }, OPERATOR_TOKEN), {
      ...(env as unknown as Env),
      TENANCY_MODE: 'off',
    } as unknown as Env);

    expect(response.status).toBe(200);
    expect(await resultText(response)).toContain('No items matched');
  });
});

/**
 * Issue #215: the gate charges per `tools/call` in the request, not per request. A batch of N calls does N
 * executions, so it must cost N weights on the daily counter and N draws on the rate bucket.
 */
describe('a batch is charged per tool call', () => {
  function batch(names: string[], token: string | null = TOKEN_A): Request {
    return new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(
        names.map((name, index) => ({
          jsonrpc: '2.0',
          id: index + 1,
          method: 'tools/call',
          params: { name, arguments: name === 'zotero_pdf_pages' ? { attachmentKey: 'AAAA' } : {} },
        })),
      ),
    });
  }

  function clockAtNoon(): Date {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(now);
    return now;
  }

  /** A store that answers the gate's metadata and every search; a render attempt fails inside the tool, after its charge. */
  function stubStore(): void {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
      if (call.url.pathname === `/users/${OWN}/items/top`) {
        return Response.json([], { headers: { 'Total-Results': '0' } });
      }
      // 500, not 503: a read that gets a 503 is now retried after real waits, and this stub only needs the render to fail.
      return new Response('unavailable', { status: 500 });
    });
  }

  it('charges a batch of renders one render weight each', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    const repo = new TenantsRepository(db);
    stubStore();

    await run(batch(['zotero_pdf_pages', 'zotero_pdf_pages', 'zotero_pdf_pages']));

    // Three renders at 20 each. Charged once per request this would read 20.
    expect(await repo.getUsage(TENANT_A, now, 'render')).toBe(3 * USAGE_RENDER_WEIGHT);
    expect(await repo.getUsage(TENANT_A, now, 'read')).toBe(0);
  });

  it('charges a mixed batch each call at its own kind', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    const repo = new TenantsRepository(db);
    stubStore();

    await run(batch(['zotero_search', 'zotero_pdf_pages', 'zotero_search', 'zotero_pdf_pages']));

    expect(await repo.getUsage(TENANT_A, now, 'render')).toBe(2 * USAGE_RENDER_WEIGHT);
    expect(await repo.getUsage(TENANT_A, now, 'read')).toBe(2);
  });

  it('charges a batch of reads one read each', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubStore();

    const response = await run(batch(Array.from({ length: 5 }, () => 'zotero_search')));

    expect(response.status).toBe(200);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(5);
  });

  it('paces a batch by its total weight, and spends no daily budget when the bucket refuses it', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    stubFetch(() => {
      throw new Error('a paced batch must not reach Zotero or the renderer');
    });

    // The burst is 360 read-equivalents: eighteen renders fit, the nineteenth does not.
    const fits = Math.floor(RATE_BURST / USAGE_RENDER_WEIGHT);
    expect(fits).toBe(18);
    const response = await run(batch(Array.from({ length: fits + 1 }, () => 'zotero_pdf_pages')));

    expect(response.status).toBe(429);
    expect(((await response.json()) as { code?: string }).code).toBe('rate_limit');
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'render')).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses a batch the daily cap cannot cover, before any tool runs', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    const repo = new TenantsRepository(db);
    // Room for exactly one more render.
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP - USAGE_RENDER_WEIGHT, now, 'render');
    stubFetch(() => {
      throw new Error('a capped batch must not reach Zotero or the renderer');
    });

    const response = await run(batch(['zotero_pdf_pages', 'zotero_pdf_pages']));

    expect(response.status).toBe(429);
    expect(((await response.json()) as { code?: string }).code).toBe('daily_cap');
    expect(calls).toHaveLength(0);
  });

  it('refuses a batch over the bound before any tool runs, and charges nothing for it', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubFetch(() => {
      throw new Error('an over-long batch must not reach Zotero');
    });

    const response = await run(batch(Array.from({ length: MAX_BATCH + 1 }, () => 'zotero_search')));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32600);
    expect(calls).toHaveLength(0);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(0);
  });

  it('issue #226: a batch whose last entry would overflow the cap leaves the day untouched', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    const repo = new TenantsRepository(db);
    // One render's worth of room left: a loop over the entries would charge the
    // two reads and then refuse the render, keeping the reads spent for a request
    // that ran nothing.
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP - USAGE_RENDER_WEIGHT, now, 'render');
    stubFetch(() => {
      throw new Error('a capped batch must not reach Zotero or the renderer');
    });

    const response = await run(batch(['zotero_search', 'zotero_search', 'zotero_pdf_pages']));

    expect(response.status).toBe(429);
    expect(((await response.json()) as { code?: string }).code).toBe('daily_cap');
    expect(await repo.getUsage(TENANT_A, now, 'read')).toBe(0);
    expect(await repo.getUsage(TENANT_A, now, 'render')).toBe(USAGE_DAILY_CAP - USAGE_RENDER_WEIGHT);
    expect(calls).toHaveLength(0);
  });

  it('issue #226: a refused batch leaves the pacing bucket exactly as it was', async () => {
    await seedTenant({ credential: 'plain', writesOptIn: true });
    const now = clockAtNoon();
    // Twenty tokens left: a loop would spend them on the render and then refuse
    // the read, leaving the render's tokens drawn for a request that ran nothing.
    await db
      .prepare('INSERT INTO usage_rate (tenant_id, tokens, updated_at) VALUES (?, 20, ?)')
      .bind(TENANT_A, now.getTime())
      .run();
    stubFetch(() => {
      throw new Error('a paced batch must not reach Zotero or the renderer');
    });

    const response = await run(batch(['zotero_pdf_pages', 'zotero_search']));

    expect(response.status).toBe(429);
    expect(((await response.json()) as { code?: string }).code).toBe('rate_limit');
    const stored = await db
      .prepare('SELECT tokens, updated_at FROM usage_rate WHERE tenant_id = ?')
      .bind(TENANT_A)
      .first<{ tokens: number; updated_at: number }>();
    expect(stored).toEqual({ tokens: 20, updated_at: now.getTime() });
    expect(calls).toHaveLength(0);
  });
});

/**
 * Issue #363: a batched call is charged per key, on the rate bucket and on the daily cap, from the request alone and
 * before anything upstream. The tool's own parser prices it (`toolReadUnits`), so a batch can never reach more of
 * Zotero than it paid for.
 */
describe('a batched call is charged per key', () => {
  const key = (n: number) => `ABCD${String(n).padStart(4, '0')}`;
  const keys = (count: number) => Array.from({ length: count }, (_, i) => key(i));

  function clockAtNoon(): Date {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.setSystemTime(now);
    return now;
  }

  /** Metadata, children lists and the annotation lookups all answer empty, so only the charge is under test. */
  function stubLibrary(): void {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
      if (call.url.pathname.endsWith('/children')) return Response.json([]);
      if (call.url.pathname === `/users/${OWN}/items/top` || call.url.pathname === `/users/${OWN}/items`) {
        return Response.json([], { headers: { 'Total-Results': '0' } });
      }
      if (call.url.pathname.startsWith(`/users/${OWN}/items/`)) {
        return Response.json({ key: 'X', data: { key: 'X', itemType: 'attachment' } });
      }
      return new Response('unexpected', { status: 500 });
    });
  }

  const upstream = () => calls.filter((call) => call.url.pathname.startsWith(`/users/${OWN}/items`));

  async function tokens(): Promise<number | null> {
    const row = await db
      .prepare('SELECT tokens FROM usage_rate WHERE tenant_id = ?')
      .bind(TENANT_A)
      .first<{ tokens: number }>();
    return row?.tokens ?? null;
  }

  it('charges 25 keys as 25 on the daily cap and 25 on the bucket, and fetches 25 lists', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();

    const response = await run(toolCall('zotero_list_children', { itemKeys: keys(25) }));

    expect(response.status).toBe(200);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(25);
    expect(await tokens()).toBe(RATE_BURST - 25);
    expect(upstream()).toHaveLength(25);
  });

  it('charges the single form one, exactly as before', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();

    const response = await run(toolCall('zotero_list_children', { itemKey: key(1) }));

    expect(response.status).toBe(200);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(1);
    expect(await tokens()).toBe(RATE_BURST - 1);
    expect(upstream()).toHaveLength(1);
  });

  it('charges a batch of annotation keys two per key', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();

    const response = await run(toolCall('zotero_get_annotations', { attachmentKeys: keys(7) }));

    expect(response.status).toBe(200);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(14);
    expect(await tokens()).toBe(RATE_BURST - 14);
  });

  it('charges a repeated key once, and fetches it once', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();

    await run(toolCall('zotero_list_children', { itemKeys: Array.from({ length: 25 }, () => key(3)) }));

    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(1);
    expect(upstream()).toHaveLength(1);
  });

  it.each([
    ['more than the bound', { itemKeys: keys(26) }],
    ['a non-string entry', { itemKeys: [key(1), 7] }],
    ['an object in place of a list', { itemKeys: { length: 1_000_000 } }],
    ['both forms at once', { itemKey: key(1), itemKeys: keys(25) }],
    ['an empty list', { itemKeys: [] }],
  ])('refuses %s, charges one and fetches nothing', async (_label, args) => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();

    const response = await run(toolCall('zotero_list_children', args));

    expect(response.status).toBe(200);
    expect(((await bodyOf(response)).result as { isError?: boolean }).isError).toBe(true);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(1);
    expect(await tokens()).toBe(RATE_BURST - 1);
    expect(upstream()).toHaveLength(0);
  });

  it('refuses a request whose keys the bucket cannot cover, and moves nothing', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    await db
      .prepare('INSERT INTO usage_rate (tenant_id, tokens, updated_at) VALUES (?, 10, ?)')
      .bind(TENANT_A, now.getTime())
      .run();
    stubFetch(() => {
      throw new Error('a paced batch must not reach Zotero');
    });

    const response = await run(toolCall('zotero_list_children', { itemKeys: keys(25) }));

    expect(response.status).toBe(429);
    const body = (await response.json()) as { code?: string; retryAfterSeconds?: number };
    expect(body.code).toBe('rate_limit');
    // 25 needed, 10 held, one token a second.
    expect(body.retryAfterSeconds).toBe(15);
    expect(await tokens()).toBe(10);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses a request whose keys the daily cap cannot cover, and moves nothing', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    const repo = new TenantsRepository(db);
    await repo.incrementUsage(TENANT_A, USAGE_DAILY_CAP - 3, now);
    stubFetch(() => {
      throw new Error('a capped batch must not reach Zotero');
    });

    const response = await run(toolCall('zotero_list_children', { itemKeys: keys(4) }));

    expect(response.status).toBe(429);
    expect(((await response.json()) as { code?: string }).code).toBe('daily_cap');
    expect(await repo.getUsage(TENANT_A, now, 'read')).toBe(USAGE_DAILY_CAP - 3);
    expect(calls).toHaveLength(0);
  });

  it('sums the keys across the calls of a JSON-RPC batch', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();
    const message = (id: number, name: string, args: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });

    const response = await run(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_A}` },
        body: JSON.stringify([
          message(1, 'zotero_list_children', { itemKeys: keys(10) }),
          message(2, 'zotero_get_annotations', { attachmentKeys: keys(5) }),
          message(3, 'zotero_search', {}),
        ]),
      }),
    );

    expect(response.status).toBe(200);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(21);
    expect(await tokens()).toBe(RATE_BURST - 21);
  });

  it('cannot reach past the bucket by stacking full batches in one request', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubFetch(() => {
      throw new Error('an over-bucket request must not reach Zotero');
    });
    // Nineteen calls of 25 keys is 475, past the 360 bucket: one draw can never cover it.
    const calls19 = Array.from({ length: 19 }, (_, index) => ({
      jsonrpc: '2.0',
      id: index + 1,
      method: 'tools/call',
      params: { name: 'zotero_list_children', arguments: { itemKeys: keys(25) } },
    }));

    const response = await run(
      new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN_A}` },
        body: JSON.stringify(calls19),
      }),
    );

    expect(response.status).toBe(429);
    const body = (await response.json()) as { code?: string; error?: string };
    expect(body.code).toBe('rate_limit');
    // Waiting cannot help a request bigger than the bucket, so the refusal says to split it instead of to retry.
    expect(body.error).toContain('can never fit');
    expect(body.error).toContain('Split it');
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('charges a search by the pages its tag and flags can fetch', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();
    const repo = new TenantsRepository(db);

    await run(toolCall('zotero_search', { tag: 'to-read' }));
    expect(await repo.getUsage(TENANT_A, now, 'read')).toBe(1 + TAG_RESOLVE_CALLS);

    await run(toolCall('zotero_search', { hasAnnotations: true }));
    expect(await repo.getUsage(TENANT_A, now, 'read')).toBe(
      1 + TAG_RESOLVE_CALLS + FLAG_SEARCH_PAGES + ANNOTATION_SCAN_PAGES + ATTACHMENT_LOOKUPS,
    );
  });

  it('charges a flagged search whatever the scan turns out to need', async () => {
    await seedTenant({ credential: 'plain' });
    const now = clockAtNoon();
    stubLibrary();

    // The stub library is empty, so the scan stops after one page; the price is still the ceiling.
    const response = await run(toolCall('zotero_search', { hasNotes: true }));

    expect(response.status).toBe(200);
    expect(await new TenantsRepository(db).getUsage(TENANT_A, now, 'read')).toBe(FLAG_SEARCH_PAGES + NOTE_SCAN_PAGES);
  });

  it('does not meter the deployment credential, batched or not', async () => {
    await seedTenant();
    stubFetch((call) => {
      if (call.url.pathname.endsWith('/children')) return Response.json([]);
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });

    const response = await run(
      mcpRequest('tools/call', { name: 'zotero_list_children', arguments: { itemKeys: keys(25) } }, OPERATOR_TOKEN),
      { ...(env as unknown as Env), TENANCY_MODE: 'off' } as unknown as Env,
    );

    expect(response.status).toBe(200);
    expect(await tokens()).toBeNull();
  });
});

/**
 * Issue #363: the hosted limits are told to the clients of the hosted tenant paths, and to no one else. The MCP core
 * carries no pacing copy; this Worker supplies it through the host, so the deployment credential (not metered, so
 * nothing to say) and any self-hosted server see none.
 */
describe('the pacing text a client reads', () => {
  const note = hostedPacingNote();
  const COSTED = ['zotero_search', 'zotero_list_children', 'zotero_get_annotations'];
  const MODERN = '2026-07-28';

  function stubKey(): void {
    stubFetch((call) => {
      if (call.url.pathname === '/keys/current') return Response.json(KEY_BODY);
      if (call.url.pathname === `/users/${OWN}/groups`) return Response.json([]);
      return new Response('unexpected', { status: 500 });
    });
  }

  type Listed = { name: string; description: string }[];
  const listed = async (response: Response) => ((await response.json()) as { result: { tools: Listed } }).result.tools;
  const instructionsOf = async (response: Response) =>
    ((await response.json()) as { result: { instructions: string } }).result.instructions;
  const modern = (method: string) => ({ 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method });
  const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } };
  const offEnv = () => ({ ...(env as unknown as Env), TENANCY_MODE: 'off' }) as unknown as Env;

  it('puts the note on the three costed tools in a tenant tools/list, legacy and modern', async () => {
    await seedTenant({ credential: 'plain' });
    stubKey();

    const eras: [Record<string, unknown>, Record<string, string>][] = [
      [{}, {}],
      [{ _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } }, modern('tools/list')],
    ];
    for (const [params, headers] of eras) {
      const tools = await listed(await run(mcpRequest('tools/list', params, TOKEN_A, headers)));
      const withNote = tools.filter((tool) => tool.description.includes(note)).map((tool) => tool.name);
      expect(withNote.sort()).toEqual([...COSTED].sort());
    }
  });

  it('puts the note in the instructions of a tenant initialize and server/discover', async () => {
    await seedTenant({ credential: 'plain' });
    stubKey();

    expect(await instructionsOf(await run(mcpRequest('initialize', initialize)))).toContain(note);
    const discover = await run(
      mcpRequest(
        'server/discover',
        { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } },
        TOKEN_A,
        modern('server/discover'),
      ),
    );
    expect(await instructionsOf(discover)).toContain(note);
  });

  it('gives the unmetered deployment credential no pacing text anywhere', async () => {
    await seedTenant();
    stubFetch(() => {
      throw new Error('listing tools must not reach Zotero');
    });
    const operator = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
      run(mcpRequest(method, params, OPERATOR_TOKEN, headers), offEnv());

    for (const tool of await listed(await operator('tools/list'))) expect(tool.description).not.toContain(note);
    expect(await instructionsOf(await operator('initialize', initialize))).not.toContain(note);
    const discover = await operator(
      'server/discover',
      { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } },
      modern('server/discover'),
    );
    expect(await instructionsOf(discover)).not.toContain(note);
    expect(await instructionsOf(await operator('initialize', initialize))).not.toMatch(/burst|refill|boost/i);
  });
});

describe('the mode flag', () => {
  it('fails closed on a value it does not recognise', async () => {
    stubFetch(() => {
      throw new Error('a misconfigured mode must not reach Zotero');
    });

    const response = await run(toolCall('zotero_search', {}), tenancyEnv({ TENANCY_MODE: 'sometimes' }));

    expect(response.status).toBe(500);
    expect(calls).toHaveLength(0);
  });
});
