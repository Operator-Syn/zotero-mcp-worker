import { env } from 'cloudflare:test';
import { FileLinksRepository, TenantsRepository } from '@zmcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import {
  DELETE_PAGE_CAP,
  deleteTenantCopies,
  isExpired,
  RETENTION_DAYS,
  RETENTION_MS,
  tenantPrefix,
} from '../src/retention';
import { asText, findTool } from '../src/tools';
import { clearLibraryCache } from '../src/zotero';
import wranglerConfig from '../wrangler.jsonc?raw';
import { db, resetSchema, TEST_ENV } from './helpers/isolation';

/**
 * The policy's one number and the two paths that carry it. The bucket lifecycle
 * rule is the backstop and lives outside this repository; these tests hold the
 * code: an expired copy is never served, and a disconnect deletes it now.
 */

const ATTACHMENT = 'CTZ6FZ8W';
const PDF_KEY = `pdfs/group-6767052/${ATTACHMENT}/rodio-2023.pdf`;
const PAGE_PREFIX = `pdfs/group-6767052/${ATTACHMENT}/pages`;
const PAGE_KEY = `${PAGE_PREFIX}/page-1.png`;

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture, not a real document\n%%EOF\n');
const OLD_BYTES = new TextEncoder().encode('%PDF-1.7\n% an expired fixture\n%%EOF\n');
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), (char) => char.charCodeAt(0));

const bucket = () => (env as unknown as Env).PDF_BUCKET;

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

/** The real binding, with every delete recorded, so "the delete happened" is asserted. */
function recordingBucket(): { bucket: R2Bucket; deletes: string[] } {
  const real = bucket();
  const deletes: string[] = [];
  const wrapped = new Proxy(real, {
    get(target, property) {
      if (property === 'delete') {
        return async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          deletes.push(...list);
          return target.delete(keys);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { bucket: wrapped, deletes };
}

function withBucket(replacement: R2Bucket): Env {
  return new Proxy(env as unknown as Env, {
    get(target, property) {
      if (property === 'PDF_BUCKET') return replacement;
      return Reflect.get(target, property);
    },
  });
}

interface Call {
  method: string;
  url: URL;
}

let calls: Call[] = [];

function stubZotero(renderer: (() => Response) | null): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push({ method: init?.method ?? 'GET', url });
      if (url.hostname === 'pdf-render.example') {
        return renderer?.() ?? Response.json({ error: 'no renderer in this test' }, { status: 500 });
      }
      if (url.pathname.endsWith('/file')) {
        return new Response(PDF_BYTES, { headers: { 'content-type': 'application/pdf' } });
      }
      return Response.json({
        key: ATTACHMENT,
        version: 1,
        data: {
          key: ATTACHMENT,
          itemType: 'attachment',
          filename: 'rodio-2023.pdf',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
        },
      });
    }),
  );
}

function renderedResponse(pages: number[]): Response {
  return Response.json({
    pageCount: 16,
    rendered: pages.map((page) => ({ page, width: 1020, height: 1320, pngBase64: PNG_BASE64 })),
  });
}

/** Put the clock far enough past an object's `uploaded` time for it to expire. */
function expireEverything(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(Date.now() + RETENTION_MS + 60_000));
}

function attached(): { method: string; url: URL }[] {
  return calls.filter((call) => call.url.pathname.endsWith('/file'));
}

beforeEach(async () => {
  calls = [];
  clearLibraryCache();
  for (const prefix of ['pdfs/', 'tenants/']) {
    const existing = await bucket().list({ prefix });
    for (const object of existing.objects) await bucket().delete(object.key);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the policy number', () => {
  it('1: pins the promise at seven days, not at the constant’s own value', () => {
    expect(RETENTION_DAYS).toBe(7);
    expect(RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('2: is not expired a millisecond before uploaded + RETENTION_MS, and is at it', () => {
    const uploaded = new Date('2026-01-01T00:00:00.000Z');
    const boundary = uploaded.getTime() + RETENTION_MS;

    expect(isExpired({ uploaded }, boundary - 1)).toBe(false);
    expect(isExpired({ uploaded }, boundary)).toBe(true);
  });
});

describe('the read path', () => {
  it('3: an expired PDF is deleted and re-fetched from Zotero', async () => {
    await bucket().put(PDF_KEY, OLD_BYTES, { httpMetadata: { contentType: 'application/pdf' } });
    expireEverything();
    stubZotero(null);
    const { bucket: wrapped, deletes } = recordingBucket();

    const text = asText(await tool('zotero_download_pdf').run(withBucket(wrapped), { attachmentKey: ATTACHMENT }));

    expect(deletes).toContain(PDF_KEY);
    expect(attached()).toHaveLength(1);
    expect(text).toContain('Stored rodio-2023.pdf');
    const stored = await bucket().get(PDF_KEY);
    expect(new Uint8Array((await stored?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PDF_BYTES);
  });

  it('4: an expired page is deleted and rendered from Zotero and the renderer again', async () => {
    await bucket().put(PAGE_KEY, OLD_BYTES, { httpMetadata: { contentType: 'image/png' } });
    expireEverything();
    stubZotero(() => renderedResponse([1]));
    const { bucket: wrapped, deletes } = recordingBucket();

    const text = asText(
      await tool('zotero_pdf_pages').run(withBucket(wrapped), { attachmentKey: ATTACHMENT, pages: '1' }),
    );

    expect(deletes).toContain(PAGE_KEY);
    expect(attached()).toHaveLength(1);
    expect(calls.some((call) => call.url.hostname === 'pdf-render.example')).toBe(true);
    expect(text).toContain(`page 1 → ${PAGE_KEY}`);
    const stored = await bucket().get(PAGE_KEY);
    expect(new Uint8Array((await stored?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PNG_BYTES);
  });
});

// ---------------------------------------------------------------------------
// Disconnect: copies go first, the credential row second. The second tenant's
// prefix is the case that matters — a prefix delete crossing tenants is data
// loss, and the credential survives a bucket failure rather than orphaning
// objects it can no longer name.
// ---------------------------------------------------------------------------

const LIVE_SESSION = 'live-session-id-0000000000000000';
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

function connectRequest(pathname: string, method = 'GET'): Request {
  return new Request(new URL(pathname, String(TEST_ENV.MCP_RESOURCE)), {
    method,
    headers: { cookie: `connect_session=${LIVE_SESSION}` },
  });
}

function envFor(accountId: number, replacements: Record<string, unknown> = {}): Env {
  return {
    ...(TEST_ENV as unknown as Record<string, unknown>),
    ...replacements,
    AUTH: { validateConnectSession: async () => ({ accountId }) },
  } as unknown as Env;
}

async function accountWithTenant(tenantId: string): Promise<number> {
  const repository = new TenantsRepository(db());
  const account = await repository.createAccount({
    authIssuer: 'https://auth.example',
    authSubject: `retention-${tenantId}`,
  });
  await repository.createTenant({ id: tenantId, accountId: account.id });
  await repository.createCredential({
    tenantId,
    zoteroUserId: '1001',
    ciphertext: 'ciphertext',
    iv: 'iv',
    keyVersion: 1,
  });
  return account.id;
}

async function credentialCount(tenantId: string): Promise<number> {
  const row = await db()
    .prepare('SELECT COUNT(*) AS count FROM zotero_credentials WHERE tenant_id = ?')
    .bind(tenantId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function tenantObjectCount(tenantId: string): Promise<number> {
  const listed = await bucket().list({ prefix: tenantPrefix(`tenants/${tenantId}/pdfs`) });
  return listed.objects.length;
}

async function seedCopies(): Promise<void> {
  await bucket().put(`${tenantPrefix(`tenants/${TENANT_A}/pdfs`)}group-1/${ATTACHMENT}/a.pdf`, PDF_BYTES);
  await bucket().put(`${tenantPrefix(`tenants/${TENANT_A}/pdfs`)}group-1/${ATTACHMENT}/pages/page-1.png`, PNG_BYTES);
  await bucket().put(`${tenantPrefix(`tenants/${TENANT_B}/pdfs`)}group-1/${ATTACHMENT}/b.pdf`, PDF_BYTES);
}

describe('disconnect', () => {
  beforeEach(async () => {
    await resetSchema();
  });

  it('5: deletes every object under the tenant’s own prefix', async () => {
    const accountId = await accountWithTenant(TENANT_A);
    await seedCopies();

    const response = await worker.fetch(connectRequest('/connect/disconnect', 'POST'), envFor(accountId), {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    expect(await tenantObjectCount(TENANT_A)).toBe(0);
    expect(await credentialCount(TENANT_A)).toBe(0);
  });

  it('6: leaves another tenant’s objects untouched', async () => {
    const accountId = await accountWithTenant(TENANT_A);
    await seedCopies();

    const response = await worker.fetch(connectRequest('/connect/disconnect', 'POST'), envFor(accountId), {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    expect(await tenantObjectCount(TENANT_B)).toBe(1);
  });

  it('7: follows `truncated` across pages and stops at the page cap', async () => {
    const pages = [
      { keys: ['a', 'b'], truncated: true },
      { keys: ['c'], truncated: false },
    ];
    let listed = 0;
    const deleted: string[][] = [];
    const paged = {
      async list() {
        const page = pages[Math.min(listed, pages.length - 1)] as (typeof pages)[number];
        listed += 1;
        return {
          objects: page.keys.map((key) => ({ key })),
          truncated: page.truncated,
          cursor: page.truncated ? `cursor-${listed}` : undefined,
        };
      },
      async delete(keys: string | string[]) {
        deleted.push(Array.isArray(keys) ? keys : [keys]);
      },
    } as unknown as R2Bucket;

    await expect(deleteTenantCopies({ PDF_BUCKET: paged }, 'tenants/x/pdfs')).resolves.toBe(3);
    expect(deleted).toEqual([['a', 'b'], ['c']]);
    expect(listed).toBe(2);

    let endless = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const uncapped = {
      async list() {
        endless += 1;
        return { objects: [{ key: `k${endless}` }], truncated: true, cursor: `c${endless}` };
      },
      async delete() {},
    } as unknown as R2Bucket;

    await expect(deleteTenantCopies({ PDF_BUCKET: uncapped }, 'tenants/x/pdfs')).resolves.toBe(DELETE_PAGE_CAP);
    expect(endless).toBe(DELETE_PAGE_CAP);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('8: a failed bucket delete keeps the credential and answers 502', async () => {
    const accountId = await accountWithTenant(TENANT_A);
    await seedCopies();
    const real = bucket();
    const refusing = new Proxy(real, {
      get(target, property) {
        if (property === 'delete') {
          return async () => {
            throw new Error('bucket refused the delete');
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const response = await worker.fetch(
      connectRequest('/connect/disconnect', 'POST'),
      envFor(accountId, { PDF_BUCKET: refusing }),
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );

    expect(response.status).toBe(502);
    expect(await credentialCount(TENANT_A)).toBe(1);
    expect(await tenantObjectCount(TENANT_A)).toBe(2);
  });

  it('9: disconnecting twice answers 200 and the second call deletes nothing', async () => {
    const accountId = await accountWithTenant(TENANT_A);
    await seedCopies();
    const { bucket: wrapped, deletes } = recordingBucket();
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const first = await worker.fetch(
      connectRequest('/connect/disconnect', 'POST'),
      envFor(accountId, { PDF_BUCKET: wrapped }),
      ctx,
    );
    expect(first.status).toBe(200);
    const afterFirst = deletes.length;
    expect(afterFirst).toBe(2);

    const second = await worker.fetch(
      connectRequest('/connect/disconnect', 'POST'),
      envFor(accountId, { PDF_BUCKET: wrapped }),
      ctx,
    );
    expect(second.status).toBe(200);
    expect(deletes.length).toBe(afterFirst);
    expect(await credentialCount(TENANT_A)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The cron's second job: a file link that has ended is dropped on the schedule,
// not only when a tenant next makes one (#212).
// ---------------------------------------------------------------------------

describe('the cron sweeps file links (#212)', () => {
  const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

  beforeEach(async () => {
    await resetSchema();
  });

  /** One ended link and one live one, aged in place because `create` sweeps at its own clock. */
  async function seedLinks(): Promise<void> {
    const repository = new FileLinksRepository(db());
    const now = Date.now();
    for (const tokenHash of ['ended', 'live']) {
      await repository.create({
        tokenHash,
        tenantId: 'tenant-a',
        objectKey: `tenants/tenant-a/pdfs/group-1/${ATTACHMENT}/${tokenHash}.pdf`,
        filename: `${tokenHash}.pdf`,
        now,
      });
    }
    await db()
      .prepare('UPDATE file_links SET expires_at = ? WHERE token_hash = ?')
      .bind(now - 1, 'ended')
      .run();
  }

  async function hashes(): Promise<string[]> {
    const rows = await db()
      .prepare('SELECT token_hash FROM file_links ORDER BY token_hash')
      .all<{ token_hash: string }>();
    return rows.results.map((row) => row.token_hash);
  }

  it('11: drops an ended link on the scheduled run and leaves a live one alone', async () => {
    await seedLinks();
    expect(await hashes()).toEqual(['ended', 'live']);

    await worker.scheduled({} as ScheduledController, TEST_ENV, CTX);

    expect(await hashes()).toEqual(['live']);
  });

  it('12: logs and carries on when the link sweep cannot run', async () => {
    await db().batch([db().prepare('DROP TABLE file_links')]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(worker.scheduled({} as ScheduledController, TEST_ENV, CTX)).resolves.toBeUndefined();

    expect(logged.mock.calls.some((call) => String(call[0]).includes('file link sweep'))).toBe(true);
    logged.mockRestore();
  });
});

describe('configuration', () => {
  it('10: no cron trigger sweeps the bucket: the one cron works on D1 rows only (#182, #212)', () => {
    // Retention is enforced on the read path and by the bucket's own lifecycle rule. The Worker's one cron
    // closes expired donation invoices (`tests/invoice-expiry.test.ts`) and drops ended file links (the describe
    // above); it never lists or deletes a bucket object.
    expect(wranglerConfig.match(/"crons"\s*:\s*\[([^\]]*)\]/)?.[1]?.trim()).toBe('"*/15 * * * *"');
  });
});
