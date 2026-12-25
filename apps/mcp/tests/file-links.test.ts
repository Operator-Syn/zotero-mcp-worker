import { env } from 'cloudflare:test';
import { FILE_LINK_TTL_MS, FileLinksRepository } from '@zmcp/core';
import {
  asText,
  clearLibraryCache,
  findTool,
  MAX_INLINE_PDF_BYTES,
  RETENTION_MS,
  type ToolContentBlock,
  type ZoteroAccess,
} from '@zmcp/mcp-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration0015 from '../../../packages/core/migrations/0015_file_links.sql?raw';
import { fileLinkHost } from '../src/filelinks';
import worker from '../src/index';
import { TEST_ENV } from './helpers/isolation';

/**
 * The PDF download link (issue #90): `zotero_download_pdf` makes one, `GET /files/<token>` serves the stored copy.
 * Zotero is a `fetch` stub; the R2 bucket and D1 are the real test bindings, and the link is followed through the real
 * Worker, so the route, the hash lookup and the bucket read are all exercised.
 */

const ATTACHMENT = 'CTZ6FZ8W';
const GROUP = '222';
const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture, not a real document\n%%EOF\n');
const bucket = () => (env as unknown as Env).PDF_BUCKET;
const db = () => (env as unknown as Env).DB;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function access(tenantId: string): ZoteroAccess {
  return {
    mode: 'tenant',
    apiKey: 'zotero-key-for-tests',
    tenantId,
    keyVersion: 1,
    reach: {
      userID: '111',
      access: { user: { library: true, write: false }, groups: { [GROUP]: { library: true, write: false } } },
      groups: [{ id: GROUP, name: 'Shared Lab' }],
    },
  };
}

function stubZotero(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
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

const download = (tenantId: string | null, args: Record<string, unknown> = {}) =>
  findTool('zotero_download_pdf')?.run(
    env as unknown as Env,
    { attachmentKey: ATTACHMENT, library: GROUP, ...args },
    undefined,
    tenantId === null ? undefined : access(tenantId),
    fileLinkHost(env as unknown as Env),
  ) as Promise<string | ToolContentBlock[]>;

function blocksOf(result: string | ToolContentBlock[]): ToolContentBlock[] {
  expect(typeof result).not.toBe('string');
  return result as ToolContentBlock[];
}

function linkOf(blocks: ToolContentBlock[]): { uri: string; name: string; mimeType: string; size: number } {
  const found = blocks.find((block) => block.type === 'resource_link');
  if (found === undefined || found.type !== 'resource_link') throw new Error('no resource_link block');
  return found;
}

const follow = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), TEST_ENV, CTX);

async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

beforeEach(async () => {
  clearLibraryCache();
  await db().batch([db().prepare('DROP TABLE IF EXISTS file_links')]);
  await db().batch(statements(migration0015).map((statement) => db().prepare(statement)));
  for (const prefix of ['pdfs/', 'tenants/']) {
    const existing = await bucket().list({ prefix });
    for (const object of existing.objects) await bucket().delete(object.key);
  }
  stubZotero();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the download link in the result', () => {
  it('adds a resource_link and the URL to a plain download, and says how to attach the file itself', async () => {
    const blocks = blocksOf(await download('tenant-a'));

    const link = linkOf(blocks);
    expect(link.mimeType).toBe('application/pdf');
    expect(link.name).toBe('rodio-2023.pdf');
    expect(link.size).toBe(PDF_BYTES.byteLength);
    expect(link.uri).toMatch(/^https:\/\/zotero-mcp\.syn-forge\.com\/files\/zmcpf_[A-Za-z0-9_-]{43}$/);

    const text = asText(blocks);
    expect(text).toContain(link.uri);
    expect(text).toContain('valid 10 minutes');
    expect(text).toContain('inline: true');
    expect(blocks.some((block) => block.type === 'resource')).toBe(false);
  });

  it('keeps the link beside the embedded file when inline is asked for', async () => {
    const blocks = blocksOf(await download('tenant-a', { inline: true }));

    expect(blocks.map((block) => block.type)).toEqual(['text', 'resource_link', 'resource']);
    expect(asText(blocks)).toContain('attached below as an embedded resource');
  });

  it('still gives the link, and says why nothing is embedded, for a file over the inline limit', async () => {
    const key = `tenants/tenant-a/pdfs/group-${GROUP}/${ATTACHMENT}/rodio-2023.pdf`;
    await bucket().put(key, new Uint8Array(MAX_INLINE_PDF_BYTES + 1), {
      httpMetadata: { contentType: 'application/pdf' },
    });

    const blocks = blocksOf(await download('tenant-a', { inline: true }));

    expect(blocks.map((block) => block.type)).toEqual(['text', 'resource_link']);
    expect(asText(blocks)).toContain('8 MB inline limit');
  });

  it('makes no link in the single-tenant deployment, which has no tenant to own one', async () => {
    // No tenant means the deployment default library, as in pdf.test.ts, so no discovery call.
    const result = await download(null, { library: undefined });

    expect(typeof result).toBe('string');
    expect(result).toContain('inline: true');
    expect(result).not.toContain('/files/');
    const count = await db().prepare('SELECT COUNT(*) AS count FROM file_links').first<{ count: number }>();
    expect(count?.count).toBe(0);
  });

  it('stores only the hash of the token', async () => {
    const link = linkOf(blocksOf(await download('tenant-a')));
    const token = link.uri.slice(link.uri.lastIndexOf('/') + 1);

    const rows = await db().prepare('SELECT * FROM file_links').all();
    expect(rows.results).toHaveLength(1);
    expect(JSON.stringify(rows.results)).not.toContain(token);
    expect(rows.results[0]).toMatchObject({ token_hash: await sha256Hex(token), tenant_id: 'tenant-a' });
  });

  it('does not fail the download when the link cannot be made', async () => {
    await db().batch([db().prepare('DROP TABLE file_links')]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await download('tenant-a');

    expect(typeof result).toBe('string');
    expect(result).toContain('Stored rodio-2023.pdf');
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('advertises inline in the schema the client reads', () => {
    const schema = findTool('zotero_download_pdf')?.inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toContain('inline');
  });
});

describe('GET /files/<token>', () => {
  async function made(tenantId = 'tenant-a'): Promise<string> {
    return linkOf(blocksOf(await download(tenantId))).uri;
  }

  it('serves the stored copy, byte for byte, as a private attachment', async () => {
    const response = await follow(await made());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toContain('filename="rodio-2023.pdf"');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PDF_BYTES);
  });

  it('answers one 404 for an unknown, malformed or short token, and 405 for anything but GET', async () => {
    const unknown = await follow(`https://zotero-mcp.syn-forge.com/files/zmcpf_${'A'.repeat(43)}`);
    const malformed = await follow('https://zotero-mcp.syn-forge.com/files/not-a-token');
    const bare = await follow('https://zotero-mcp.syn-forge.com/files/');
    expect([unknown.status, malformed.status, bare.status]).toEqual([404, 404, 404]);
    expect(await unknown.text()).toBe(await malformed.text());

    const post = await follow(await made(), { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
  });

  it('refuses a link once its ten minutes are over', async () => {
    const url = await made();
    const token = url.slice(url.lastIndexOf('/') + 1);
    await db()
      .prepare('UPDATE file_links SET expires_at = ? WHERE token_hash = ?')
      .bind(Date.now() - 1, await sha256Hex(token))
      .run();

    expect((await follow(url)).status).toBe(404);
    expect(FILE_LINK_TTL_MS).toBe(600_000);
  });

  it('refuses a link whose copy has been deleted', async () => {
    const url = await made();
    const existing = await bucket().list({ prefix: 'tenants/' });
    for (const object of existing.objects) await bucket().delete(object.key);

    expect((await follow(url)).status).toBe(404);
  });

  it('never reads an object outside the tenant the link names', async () => {
    const other = `tenants/tenant-b/pdfs/group-${GROUP}/${ATTACHMENT}/rodio-2023.pdf`;
    await bucket().put(other, PDF_BYTES, { httpMetadata: { contentType: 'application/pdf' } });
    const token = `zmcpf_${'B'.repeat(43)}`;
    await new FileLinksRepository(db()).create({
      tokenHash: await sha256Hex(token),
      tenantId: 'tenant-a',
      objectKey: other,
      filename: 'rodio-2023.pdf',
      now: Date.now(),
    });

    expect((await follow(`https://zotero-mcp.syn-forge.com/files/${token}`)).status).toBe(404);
  });

  it('cannot be used to reach /mcp or any other path, and needs no bearer', async () => {
    const url = await made();
    const response = await follow(url, { headers: { authorization: 'Bearer nonsense' } });
    expect(response.status).toBe(200);
    expect((await follow('https://zotero-mcp.syn-forge.com/filesx')).status).toBe(404);
  });

  it('does not serve a copy past its retention window, even through a link that is still open', async () => {
    const key = `tenants/tenant-a/pdfs/group-${GROUP}/${ATTACHMENT}/rodio-2023.pdf`;
    await bucket().put(key, PDF_BYTES, { httpMetadata: { contentType: 'application/pdf' } });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + RETENTION_MS + 60_000);
      const token = `zmcpf_${'C'.repeat(43)}`;
      await new FileLinksRepository(db()).create({
        tokenHash: await sha256Hex(token),
        tenantId: 'tenant-a',
        objectKey: key,
        filename: 'rodio-2023.pdf',
        now: Date.now(),
      });

      expect((await follow(`https://zotero-mcp.syn-forge.com/files/${token}`)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
    // The read deleted it, as every read of an expired copy does.
    expect(await bucket().head(key)).toBeNull();
  });

  it('puts a filename that could break a header only inside the encoded form', async () => {
    const key = `tenants/tenant-a/pdfs/group-${GROUP}/${ATTACHMENT}/odd.pdf`;
    await bucket().put(key, PDF_BYTES, { httpMetadata: { contentType: 'application/pdf' } });
    const token = `zmcpf_${'D'.repeat(43)}`;
    await new FileLinksRepository(db()).create({
      tokenHash: await sha256Hex(token),
      tenantId: 'tenant-a',
      objectKey: key,
      filename: 'we"ird; é.pdf',
      now: Date.now(),
    });

    const response = await follow(`https://zotero-mcp.syn-forge.com/files/${token}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="we_ird_ _.pdf"; filename*=UTF-8''we%22ird%3B%20%C3%A9.pdf`,
    );
  });

  it('turns a malformed token away without asking the database', async () => {
    await db().batch([db().prepare('DROP TABLE file_links')]);

    const response = await follow('https://zotero-mcp.syn-forge.com/files/not-a-token');

    expect(response.status).toBe(404);
  });

  it('answers 503 with Retry-After, not 404, when the lookup itself fails', async () => {
    const url = await made();
    await db().batch([db().prepare('DROP TABLE file_links')]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await follow(url);

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    logged.mockRestore();
  });
});
