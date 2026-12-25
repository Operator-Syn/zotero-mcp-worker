import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import { MAX_INLINE_BYTES } from '../src/render';
import { asText, findTool } from '../src/tools';
import { clearLibraryCache, type ZoteroAccess } from '../src/zotero';

/**
 * Page rendering: the record read and the file GET go to Zotero, the POST goes
 * to a separate renderer, and the PNGs land in the same R2 binding the PDF
 * download uses. The two upstreams are stubbed at the global fetch boundary and
 * told apart by host, so a test can assert the renderer was never called.
 */

const ATTACHMENT = 'CTZ6FZ8W';
const OBJECT_PREFIX = `pdfs/group-6767052/${ATTACHMENT}/pages`;

/** A real 1x1 PNG: the bytes have to round-trip through R2, so they must be genuine. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), (char) => char.charCodeAt(0));

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture, not a real document\n%%EOF\n');

interface Call {
  method: string;
  url: URL;
  body: unknown;
}

let calls: Call[] = [];

const renderCalls = () => calls.filter((call) => call.url.hostname === 'pdf-render.example');

/** Zotero answers the record then the file; anything on the renderer host goes to `render`. */
function stubUpstreams(render: (form: FormData | null) => Response, overrides: Record<string, unknown> = {}): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body });
      if (url.hostname === 'pdf-render.example') {
        return render(init?.body instanceof FormData ? init.body : null);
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
          ...overrides,
        },
      });
    }),
  );
}

/** A renderer answer for the pages the request asked for. */
function renderedResponse(pages: number[], pageCount = 16): Response {
  return Response.json({
    pageCount,
    rendered: pages.map((page) => ({ page, width: 1020, height: 1320, pngBase64: PNG_BASE64 })),
  });
}

const bucket = () => (env as unknown as McpCoreEnv).PDF_BUCKET;

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const run = (args: Record<string, unknown>) => tool('zotero_pdf_pages').run(env as unknown as McpCoreEnv, args);

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the tool to reject, but it resolved');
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
  vi.unstubAllGlobals();
});

describe('zotero_pdf_pages', () => {
  it('renders the requested pages, stores each PNG and reports keys and sizes, never the bytes', async () => {
    stubUpstreams(() => renderedResponse([1, 3]));

    const text = await run({ attachmentKey: ATTACHMENT, pages: '1,3' });

    const render = renderCalls();
    expect(render).toHaveLength(1);
    expect(render[0]?.method).toBe('POST');
    expect(render[0]?.url.pathname).toBe('/render');
    const form = render[0]?.body as FormData;
    expect(form.get('pages')).toBe('1,3');
    expect(form.get('dpi')).toBe('120');

    expect(text).toContain('Rendered 2 pages of rodio-2023.pdf at 120 dpi (the PDF has 16 pages).');
    expect(text).toContain(`page 1 → ${OBJECT_PREFIX}/page-1.png — ${PNG_BYTES.byteLength} bytes, 1020x1320 px`);
    expect(text).toContain(`page 3 → ${OBJECT_PREFIX}/page-3.png — ${PNG_BYTES.byteLength} bytes, 1020x1320 px`);
    expect(text).toContain('R2 bucket');
    // The hop through R2 exists so the answer is keys, not images.
    expect(text).not.toContain(PNG_BASE64);

    const stored = await bucket().get(`${OBJECT_PREFIX}/page-1.png`);
    expect(stored?.size).toBe(PNG_BYTES.byteLength);
    expect(stored?.httpMetadata?.contentType).toBe('image/png');
    expect(new Uint8Array((await stored?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PNG_BYTES);
  });

  it('asks for `first` and 120 dpi when neither argument is given', async () => {
    stubUpstreams(() => renderedResponse([1]));

    await run({ attachmentKey: ATTACHMENT });

    const form = renderCalls()[0]?.body as FormData;
    expect(form.get('pages')).toBe('first');
    expect(form.get('dpi')).toBe('120');
    expect(await bucket().head(`${OBJECT_PREFIX}/page-1.png`)).not.toBeNull();
  });

  it('refuses more than five pages before contacting anything', async () => {
    stubUpstreams(() => renderedResponse([1]));

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: '1,2,3,4,5,6' }));

    expect(message).toContain('6 pages');
    expect(message).toContain('at most 5');
    expect(calls).toHaveLength(0);
    expect(renderCalls()).toHaveLength(0);
  });

  it('refuses a non-numeric page list with the accepted form', async () => {
    stubUpstreams(() => renderedResponse([1]));

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: 'one,three' }));

    expect(message).toContain('comma-separated list of 1-based page numbers');
    expect(message).toContain('"1,3,5"');
    expect(calls).toHaveLength(0);
  });

  it('refuses a dpi above the renderer cap, naming the cap', async () => {
    stubUpstreams(() => renderedResponse([1]));

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: '1', dpi: 300 }));

    expect(message).toContain('300');
    expect(message).toContain('cap is 150');
    expect(calls).toHaveLength(0);
  });

  it("reports a rejected token as a deployment problem, not the caller's mistake", async () => {
    stubUpstreams(() => Response.json({ error: 'unauthorized' }, { status: 401 }));

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: '1' }));

    expect(message).toContain('rejected');
    expect(message).toContain('deployment problem');
    expect(message).toContain('RENDER_TOKEN');
    expect(message).toContain('zotero_download_pdf still works');
    expect(await bucket().head(`${OBJECT_PREFIX}/page-1.png`)).toBeNull();
  });

  it('says rendering is unavailable when the renderer cannot be reached, and points at the download', async () => {
    calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        calls.push({ method: init?.method ?? 'GET', url, body: init?.body });
        if (url.hostname === 'pdf-render.example') throw new TypeError('fetch failed: connection refused');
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

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: '1' }));

    expect(message).toContain('unavailable right now');
    expect(message).toContain('zotero_download_pdf');
    expect(await bucket().head(`${OBJECT_PREFIX}/page-1.png`)).toBeNull();
  });

  it("relays the renderer's own message for a page out of range", async () => {
    stubUpstreams(() => Response.json({ error: 'page 99 is out of range (pageCount 16)' }, { status: 400 }));

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: '99' }));

    expect(message).toContain('refused this request (400)');
    expect(message).toContain('page 99 is out of range (pageCount 16)');
    expect(message).toContain('Nothing was stored');
  });

  it('refuses a non-PDF attachment from the record, without calling the renderer', async () => {
    stubUpstreams(() => renderedResponse([1]), { contentType: 'text/plain' });

    const message = await rejection(run({ attachmentKey: ATTACHMENT, pages: '1' }));

    expect(message).toContain('415');
    expect(message).toContain('"text/plain"');
    expect(message).toContain('not a PDF');
    expect(calls).toHaveLength(1);
    expect(renderCalls()).toHaveLength(0);
  });

  it('hands the page image to the model when inline is asked for, and still stores it', async () => {
    stubUpstreams(() => renderedResponse([8]));

    const blocks = (await run({ attachmentKey: ATTACHMENT, pages: '8', inline: true })) as unknown as Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;

    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks[0]?.type).toBe('text');
    expect(blocks[0]?.text).toContain('Page 8 is attached below as an image');
    const image = blocks.find((block) => block.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    expect(image?.data).toBe(PNG_BASE64);
    // The R2 copy stays: inline is an addition, not a replacement.
    expect(await bucket().head(`${OBJECT_PREFIX}/page-8.png`)).not.toBeNull();
  });

  it('attaches several pages as images, each after its caption and in the order asked for', async () => {
    stubUpstreams(() => renderedResponse([1, 3]));

    const blocks = (await run({ attachmentKey: ATTACHMENT, pages: '1,3', inline: true })) as unknown as Array<{
      type: string;
      text?: string;
      data?: string;
    }>;

    expect(blocks.map((block) => block.type)).toEqual(['text', 'text', 'image', 'text', 'image']);
    expect(blocks[0]?.text).toContain('Pages 1, 3 are attached below as images');
    expect(blocks[1]?.text).toBe('Page 1 (1020x1320):');
    expect(blocks[3]?.text).toBe('Page 3 (1020x1320):');
    expect(blocks[2]?.data).toBe(PNG_BASE64);
    expect(blocks[4]?.data).toBe(PNG_BASE64);
    // One render for the whole request, and every page is still stored.
    expect(renderCalls()).toHaveLength(1);
    expect(await bucket().head(`${OBJECT_PREFIX}/page-1.png`)).not.toBeNull();
    expect(await bucket().head(`${OBJECT_PREFIX}/page-3.png`)).not.toBeNull();
  });

  it('attaches no image and no caption when inline is not asked for', async () => {
    stubUpstreams(() => renderedResponse([1, 3]));

    const result = await run({ attachmentKey: ATTACHMENT, pages: '1,3' });

    expect(typeof result).toBe('string');
  });

  it('treats the default page (first) as the single page inline allows', async () => {
    stubUpstreams(() => renderedResponse([1]));

    const blocks = (await run({ attachmentKey: ATTACHMENT, inline: true })) as unknown as Array<{
      type: string;
    }>;

    expect(blocks.some((block) => block.type === 'image')).toBe(true);
  });

  it('accepts a key under a synonym, so a caller that just used another tool still works', async () => {
    stubUpstreams(() => renderedResponse([1]));

    // The schema says attachmentKey; a model that has just used zotero_fulltext
    // will reach for itemKey, and that must not cost a round trip.
    const text = (await run({ itemKey: ATTACHMENT, pages: '1' })) as unknown as string;

    expect(text).toContain('page 1 →');
    expect(renderCalls()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The read-through page cache: a stored page is never rendered or rewritten.
// ---------------------------------------------------------------------------

describe('zotero_pdf_pages page cache', () => {
  const SENTINEL = new TextEncoder().encode('sentinel, not a png');

  async function seedPage(page: number, body: Uint8Array = SENTINEL): Promise<void> {
    await bucket().put(`${OBJECT_PREFIX}/page-${page}.png`, body, {
      httpMetadata: { contentType: 'image/png' },
      customMetadata: {
        library: 'group-6767052',
        attachmentKey: ATTACHMENT,
        page: String(page),
        dpi: '120',
        width: '1020',
        height: '1320',
        pageCount: '16',
      },
    });
  }

  it('renders only the missing page on a partial hit and leaves the stored page alone', async () => {
    await seedPage(1);
    stubUpstreams(() => renderedResponse([2]));

    const text = (await run({ attachmentKey: ATTACHMENT, pages: '1,2' })) as unknown as string;

    const render = renderCalls();
    expect(render).toHaveLength(1);
    const form = render[0]?.body as FormData;
    expect(form.get('pages')).toBe('2');

    expect(text).toContain(
      'Returned 2 pages of rodio-2023.pdf at 120 dpi (the PDF has 16 pages): 1 from the store, 1 rendered now.',
    );
    const first = text.indexOf(
      `page 1 → ${OBJECT_PREFIX}/page-1.png — ${SENTINEL.byteLength} bytes, 1020x1320 px (stored)`,
    );
    const second = text.indexOf(
      `page 2 → ${OBJECT_PREFIX}/page-2.png — ${PNG_BYTES.byteLength} bytes, 1020x1320 px (rendered)`,
    );
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);

    const kept = await bucket().get(`${OBJECT_PREFIX}/page-1.png`);
    expect(new Uint8Array((await kept?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(SENTINEL);
    expect(await bucket().head(`${OBJECT_PREFIX}/page-2.png`)).not.toBeNull();
  });

  it('keeps the requested order when the stored page comes second', async () => {
    await seedPage(3);
    stubUpstreams(() => renderedResponse([1, 2]));

    const text = (await run({ attachmentKey: ATTACHMENT, pages: '1,3,2' })) as unknown as string;

    const form = renderCalls()[0]?.body as FormData;
    expect(form.get('pages')).toBe('1,2');
    const order = [1, 3, 2].map((page) => text.indexOf(`page ${page} →`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).toContain('(stored)');
    expect(text.match(/\(rendered\)/g)).toHaveLength(2);
  });

  it('attaches several stored pages as images with no Zotero file fetch and no render', async () => {
    await seedPage(1, PNG_BYTES);
    await seedPage(2, PNG_BYTES);
    stubUpstreams(() => renderedResponse([1, 2]));

    const blocks = (await run({ attachmentKey: ATTACHMENT, pages: '1,2', inline: true })) as unknown as Array<{
      type: string;
      data?: string;
    }>;

    expect(blocks.filter((block) => block.type === 'image').map((block) => block.data)).toEqual([
      PNG_BASE64,
      PNG_BASE64,
    ]);
    expect(renderCalls()).toHaveLength(0);
    expect(calls.some((call) => call.url.pathname.endsWith('/file'))).toBe(false);
  });

  it('attaches a stored page and a freshly rendered one together, rendering only the missing page', async () => {
    await seedPage(1, SENTINEL);
    stubUpstreams(() => renderedResponse([2]));

    const blocks = (await run({ attachmentKey: ATTACHMENT, pages: '1,2', inline: true })) as unknown as Array<{
      type: string;
      text?: string;
      data?: string;
    }>;

    const form = renderCalls()[0]?.body as FormData;
    expect(form.get('pages')).toBe('2');
    const images = blocks.filter((block) => block.type === 'image');
    expect(images).toHaveLength(2);
    expect(images[0]?.data).toBe(btoa('sentinel, not a png'));
    expect(images[1]?.data).toBe(PNG_BASE64);
    expect(blocks.filter((block) => block.type === 'text').map((block) => block.text)).toContain('Page 2 (1020x1320):');
  });

  it('names a page that would pass the inline byte budget instead of attaching it or dropping it silently', async () => {
    const big = new Uint8Array(Math.floor(MAX_INLINE_BYTES * 0.6));
    await seedPage(1, big);
    await seedPage(2, big);
    await seedPage(3, PNG_BYTES);
    stubUpstreams(() => renderedResponse([1, 2, 3]));

    const blocks = (await run({ attachmentKey: ATTACHMENT, pages: '1,2,3', inline: true })) as unknown as Array<{
      type: string;
      text?: string;
    }>;

    // Page 1 fits, page 2 would take the total past the budget, page 3 is tiny and still fits.
    const captions = blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '');
    expect(captions.some((text) => text.startsWith('Page 1 '))).toBe(true);
    expect(captions.some((text) => text.startsWith('Page 2 '))).toBe(false);
    expect(captions.some((text) => text.startsWith('Page 3 '))).toBe(true);
    expect(blocks.filter((block) => block.type === 'image')).toHaveLength(2);
    expect(captions[0]).toContain('Not attached: page 2');
    expect(captions[0]).toContain('4 MB inline budget');
    // Left out of the answer, not out of the store.
    expect(await bucket().head(`${OBJECT_PREFIX}/page-2.png`)).not.toBeNull();
  });

  it('serves a full hit from the store with no Zotero file fetch and no render', async () => {
    await seedPage(1);
    await seedPage(2);
    stubUpstreams(() => renderedResponse([1, 2]));

    const text = (await run({ attachmentKey: ATTACHMENT, pages: '1,2' })) as unknown as string;

    expect(renderCalls()).toHaveLength(0);
    expect(calls.some((call) => call.url.pathname.endsWith('/file'))).toBe(false);
    expect(text).toContain('Returned 2 stored pages of rodio-2023.pdf at 120 dpi (the PDF has 16 pages).');
    expect(text).toContain('nothing in Zotero changed');
    expect(text).not.toContain('(stored)');
  });

  it('fails when the file cannot be fetched on a partial hit, and the stored page is unharmed', async () => {
    await seedPage(1);
    stubUpstreams(() => renderedResponse([2]));
    const fetchStub = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith('/file')) return new Response('nope', { status: 500 });
      return fetchStub(input, init);
    });

    await rejection(run({ attachmentKey: ATTACHMENT, pages: '1,2' }));

    expect(renderCalls()).toHaveLength(0);
    expect(await bucket().head(`${OBJECT_PREFIX}/page-2.png`)).toBeNull();
    const kept = await bucket().get(`${OBJECT_PREFIX}/page-1.png`);
    expect(new Uint8Array((await kept?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(SENTINEL);
  });
});

// ---------------------------------------------------------------------------
// The rendered-page namespace follows the download's: a tenant sees only its
// own prefix, so two tenants sharing an attachment cannot read or replace each
// other's pages.
// ---------------------------------------------------------------------------

describe('tenant page keys', () => {
  const SHARED_GROUP = '222';
  const TENANT_PREFIX = `tenants/tenant-a/pdfs/group-${SHARED_GROUP}/${ATTACHMENT}/pages`;

  function tenantAccess(): ZoteroAccess {
    return {
      mode: 'tenant',
      apiKey: 'tenant-a-key',
      tenantId: 'tenant-a',
      keyVersion: 1,
      reach: {
        userID: '111',
        access: {
          user: { library: true, write: true },
          groups: { [SHARED_GROUP]: { library: true, write: true } },
        },
        groups: [{ id: SHARED_GROUP, name: 'Shared Lab' }],
      },
    };
  }

  it("stores pages under the calling tenant's prefix", async () => {
    stubUpstreams(() => renderedResponse([1]));

    const text = asText(
      await tool('zotero_pdf_pages').run(
        env as unknown as McpCoreEnv,
        { attachmentKey: ATTACHMENT, pages: '1', library: SHARED_GROUP },
        undefined,
        tenantAccess(),
      ),
    );

    expect(text).toContain(`page 1 → ${TENANT_PREFIX}/page-1.png`);
    // The single-tenant namespace must not be reachable from a tenant request.
    expect(text).not.toContain(`→ pdfs/group-${SHARED_GROUP}/`);
    expect(await bucket().head(`${TENANT_PREFIX}/page-1.png`)).not.toBeNull();
  });
});
