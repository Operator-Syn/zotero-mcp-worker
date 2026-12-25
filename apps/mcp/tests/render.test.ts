import { env, runDurableObjectAlarm } from 'cloudflare:test';
import {
  AdmissionRepository,
  encryptKey,
  type MasterKeyring,
  TenantsRepository,
  USAGE_DAILY_CAP,
  USAGE_RENDER_WEIGHT,
} from '@zmcp/core';
import { clearLibraryCache } from '@zmcp/mcp-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0001 from '../../../packages/core/migrations/0001_tenants.sql?raw';
import migration0002 from '../../../packages/core/migrations/0002_tenant_tokens.sql?raw';
import migration0003 from '../../../packages/core/migrations/0003_tenant_boost.sql?raw';
import migration0006 from '../../../packages/core/migrations/0006_usage_rate.sql?raw';
import migration0010 from '../../../packages/core/migrations/0010_access_tokens.sql?raw';
import migration0013 from '../../../packages/core/migrations/0013_admissions.sql?raw';
import worker from '../src/index';
import { acquireRender, RENDER_SLOT_TTL_MS } from '../src/rendergate';

/**
 * The render concurrency refusal at the request boundary: the 503 a client can
 * tell apart from the daily cap's 429, the fact that it costs neither the
 * renderer nor the daily counter, and the fact that a completed or failed
 * dispatch returns its slot.
 *
 * The Durable Object's own count is in `rendergate.test.ts`; here every case
 * drives the real Worker so the gate's ordering is what is under test.
 */

const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const db = env.DB as D1Database;

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture, not a real document\n%%EOF\n');

const KEYRING_JSON = String((env as unknown as Env).ZOTERO_KEYRING);
const KEYRING: MasterKeyring = Object.fromEntries(
  Object.entries(JSON.parse(KEYRING_JSON) as Record<string, string>).map(([version, secret]) => [
    Number(version),
    Uint8Array.from(atob(secret), (char) => char.charCodeAt(0)),
  ]),
);

interface Call {
  method: string;
  url: URL;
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
        body: init?.body,
      };
      calls.push(call);
      return handler(call);
    }),
  );
}

/** A store that answers the tenant reach and one attachment; the renderer is stubbed separately. */
function stubRenderSuccess(record: Record<string, unknown>): void {
  stubFetch((call) => {
    if (call.url.pathname === '/keys/current') {
      return Response.json({ userID: 111, username: 'render-test', access: { user: { library: true, write: true } } });
    }
    if (call.url.pathname === '/users/111/groups') return Response.json([]);
    if (call.url.hostname === 'pdf-render.example') {
      return Response.json({
        pageCount: 1,
        rendered: [{ page: 1, width: 1, height: 1, pngBase64: PNG_BASE64 }],
      });
    }
    if (call.url.pathname.endsWith('/file')) {
      return new Response(PDF_BYTES, { headers: { 'content-type': 'application/pdf' } });
    }
    if (call.url.pathname === '/users/111/items/AAAA') {
      return Response.json({
        key: 'AAAA',
        version: 1,
        data: {
          key: 'AAAA',
          itemType: 'attachment',
          filename: 'fixture.pdf',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
          ...record,
        },
      });
    }
    throw new Error(`unexpected ${call.method} ${call.url.href}`);
  });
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

/**
 * One active tenant with a decryptable key and the write opt-in the render tool
 * needs. Each test uses its own id, so Durable Object storage from a previous
 * case cannot leak into it.
 */
async function seedTenant(id: string): Promise<string> {
  const repo = new TenantsRepository(db);
  const account = await repo.createAccount({ authIssuer: 'https://auth.example', authSubject: `subject-${id}` });
  await repo.createTenant({ id, accountId: account.id, status: 'active', writesOptIn: true });
  await new AdmissionRepository(db).admit({ tenantId: id, at: Date.now(), by: 'test' });
  const token = `${id}-token`;
  await repo.createTenantToken({ tenantId: id, tokenHash: await sha256Hex(token) });
  const encrypted = await encryptKey({
    plaintext: `${id}-zotero-key`,
    tenantId: id,
    keyVersion: 1,
    masterKeys: KEYRING,
  });
  await repo.createCredential({
    tenantId: id,
    zoteroUserId: '111',
    ciphertext: encrypted.ciphertext,
    iv: encrypted.iv,
    keyVersion: encrypted.keyVersion,
  });
  return token;
}

function tenancyEnv(): Env {
  return { ...(env as unknown as Env), TENANCY_MODE: 'on' } as unknown as Env;
}

function renderRequest(token: string): Request {
  return new Request('https://example.com/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zotero_pdf_pages', arguments: { attachmentKey: 'AAAA' } },
    }),
  });
}

const run = (token: string) => worker.fetch(renderRequest(token), tenancyEnv(), CTX);

interface RefusalBody {
  error?: string;
  code?: string;
  resetAt?: string;
}

interface ResultBody {
  result?: { content?: { type: string; text?: string }[]; isError?: boolean };
}

async function bodyOf<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function holdFour(tenantId: string): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    expect(await acquireRender(tenancyEnv(), tenantId)).not.toBeNull();
  }
}

beforeEach(async () => {
  await resetSchema();
  clearLibraryCache();
  const bucket = (env as unknown as Env).PDF_BUCKET;
  for (const prefix of ['pdfs/', 'tenants/']) {
    const existing = await bucket.list({ prefix });
    for (const object of existing.objects) await bucket.delete(object.key);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('render concurrency', () => {
  it('refuses the fifth render with 503, Retry-After: 1 and code render_concurrency', async () => {
    const token = await seedTenant('tenant-refuse');
    await holdFour('tenant-refuse');
    stubFetch(() => {
      throw new Error('a refused render must not reach the renderer or Zotero');
    });

    const response = await run(token);

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('1');
    const body = await bodyOf<RefusalBody>(response);
    expect(body.code).toBe('render_concurrency');
    expect(body.error).toContain('4 renders are already in flight');
  });

  it('charges neither the renderer nor the daily counter for a refused acquire', async () => {
    const token = await seedTenant('tenant-unpaid');
    // Two renders already spent today; the row is the witness.
    await new TenantsRepository(db).incrementUsage('tenant-unpaid', 40, new Date(), 'render');
    await holdFour('tenant-unpaid');
    stubFetch(() => {
      throw new Error('a refused render must not reach the renderer or Zotero');
    });

    const response = await run(token);

    expect(response.status).toBe(503);
    expect(calls).toHaveLength(0);
    const repo = new TenantsRepository(db);
    expect(await repo.getUsage('tenant-unpaid', new Date(), 'render')).toBe(40);
    expect(await repo.getUsage('tenant-unpaid', new Date(), 'read')).toBe(0);
  });

  it('releases the slot after a completed render, so the tenant can render again', async () => {
    const token = await seedTenant('tenant-success');
    stubRenderSuccess({});

    const first = await run(token);
    expect(first.status).toBe(200);
    const body = await bodyOf<ResultBody>(first);
    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.content?.[0]?.text).toContain('Rendered 1 page');

    // The dispatch boundary returned the slot: four more can be held.
    await holdFour('tenant-success');
    expect(await acquireRender(tenancyEnv(), 'tenant-success')).toBeNull();
  });

  it('releases the slot when the tool itself fails, before any renderer call', async () => {
    const token = await seedTenant('tenant-tool-error');
    stubRenderSuccess({ itemType: 'note', contentType: 'text/plain' });

    const response = await run(token);

    expect(response.status).toBe(200);
    const body = await bodyOf<ResultBody>(response);
    expect(body.result?.isError).toBe(true);
    expect(calls.some((call) => call.url.hostname === 'pdf-render.example')).toBe(false);

    await holdFour('tenant-tool-error');
  });

  it('lets the tenant render again after an abandoned slot passes the TTL', async () => {
    const token = await seedTenant('tenant-abandoned');
    vi.useFakeTimers({ toFake: ['Date'] });
    const acquiredAt = new Date('2099-01-01T00:00:00.000Z');
    vi.setSystemTime(acquiredAt);
    await holdFour('tenant-abandoned');
    expect(await acquireRender(tenancyEnv(), 'tenant-abandoned')).toBeNull();

    // The Worker that held them is treated as dead after the TTL; no release.
    vi.setSystemTime(new Date(acquiredAt.getTime() + RENDER_SLOT_TTL_MS));
    const gate = env.RENDER_GATE.get(env.RENDER_GATE.idFromName('tenant-abandoned'));
    expect(await runDurableObjectAlarm(gate)).toBe(true);

    stubRenderSuccess({});
    const response = await run(token);
    expect(response.status).toBe(200);
    expect((await bodyOf<ResultBody>(response)).result?.isError).not.toBe(true);
  });

  it('keeps the two refusals distinguishable in both directions', async () => {
    const token = await seedTenant('tenant-both');
    const repo = new TenantsRepository(db);
    const now = new Date('2026-12-20T00:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    await repo.incrementUsage('tenant-both', USAGE_DAILY_CAP, now, 'render');

    // At the daily cap with the queue free: the day is the limit, so 429.
    stubFetch(() => {
      throw new Error('a capped render must not reach either upstream');
    });
    const capped = await run(token);
    expect(capped.status).toBe(429);
    expect(capped.headers.get('Retry-After')).toBe('86400');
    const cappedBody = await bodyOf<RefusalBody>(capped);
    expect(cappedBody.code).toBe('daily_cap');
    expect(cappedBody.resetAt).toBe('2026-12-21T00:00:00.000Z');

    // The cap refusal returned its slot: the queue is free.
    await holdFour('tenant-both');

    // At the cap and at four in flight: the queue is the nearer limit, so 503.
    const queued = await run(token);
    expect(queued.status).toBe(503);
    expect(queued.headers.get('Retry-After')).toBe('1');
    expect((await bodyOf<RefusalBody>(queued)).code).toBe('render_concurrency');

    // The refused acquire still spent nothing: the row is exactly at the cap.
    expect(await repo.getUsage('tenant-both', now, 'render')).toBe(USAGE_DAILY_CAP);
    expect(USAGE_RENDER_WEIGHT).toBe(20);
  });
});
