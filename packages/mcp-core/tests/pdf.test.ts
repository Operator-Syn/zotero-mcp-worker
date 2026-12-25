import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpCoreEnv } from '../src/env';
import { MAX_INLINE_PDF_BYTES } from '../src/render';
import { asText, findTool } from '../src/tools';
import { clearLibraryCache, MAX_FILE_BYTES, type ZoteroAccess } from '../src/zotero';

/**
 * PDF storage: the record read, the file GET and the R2 object. Zotero is
 * stubbed at the global fetch boundary; the R2 binding is the one declared in
 * wrangler.jsonc, so these tests put and get real objects in the test bucket
 * rather than a stand-in. The deployment default is group 6767052, so an
 * omitted `library` costs no discovery call.
 */

const DEFAULT_LIBRARY = '/groups/6767052';
const ATTACHMENT = 'CTZ6FZ8W';
const OBJECT_KEY = `pdfs/group-6767052/${ATTACHMENT}/rodio-2023.pdf`;

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n% fixture, not a real document\n1 0 obj\n<<>>\nendobj\n%%EOF\n');

interface Call {
  method: string;
  url: URL;
}

let calls: Call[] = [];

function stubFetch(handler: (url: URL) => Response): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push({ method: init?.method ?? 'GET', url });
      return handler(url);
    }),
  );
}

const attachmentRecord = (overrides: Record<string, unknown> = {}) => ({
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

/** Answers the attachment record, then the file endpoint. */
function stubAttachment(file: () => Response, overrides: Record<string, unknown> = {}): void {
  stubFetch((url) => (url.pathname.endsWith('/file') ? file() : Response.json(attachmentRecord(overrides))));
}

const pdfResponse = () => new Response(PDF_BYTES, { headers: { 'content-type': 'application/pdf' } });

const bucket = () => (env as unknown as McpCoreEnv).PDF_BUCKET;

function tool(name: string) {
  const found = findTool(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const run = (args: Record<string, unknown>) => tool('zotero_download_pdf').run(env as unknown as McpCoreEnv, args);

/** Asserts rejection and returns the message. */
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
  // Objects persist for the life of the test runtime, so each test starts empty.
  for (const prefix of ['pdfs/', 'tenants/']) {
    const existing = await bucket().list({ prefix });
    for (const object of existing.objects) await bucket().delete(object.key);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('zotero_download_pdf', () => {
  it('stores the PDF under a deterministic key and reports its size, never the bytes', async () => {
    stubAttachment(pdfResponse);

    const text = await run({ attachmentKey: ATTACHMENT });

    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url.pathname).toBe(`${DEFAULT_LIBRARY}/items/${ATTACHMENT}`);
    expect(calls[1]?.url.pathname).toBe(`${DEFAULT_LIBRARY}/items/${ATTACHMENT}/file`);
    expect(text).toContain(`Stored rodio-2023.pdf — ${PDF_BYTES.byteLength} bytes, application/pdf.`);
    expect(text).toContain(`Object key: ${OBJECT_KEY}`);
    expect(text).toContain("server's R2 bucket");
    expect(text).not.toContain('%PDF-1.7');
  });

  it('attaches the whole PDF as an embedded resource when inline is asked for, and still stores it', async () => {
    stubAttachment(pdfResponse);

    const blocks = (await run({ attachmentKey: ATTACHMENT, inline: true })) as unknown as Array<{
      type: string;
      text?: string;
      resource?: { uri: string; mimeType: string; blob: string };
    }>;

    expect(blocks.map((block) => block.type)).toEqual(['text', 'resource']);
    expect(blocks[0]?.text).toContain(`Object key: ${OBJECT_KEY}`);
    expect(blocks[0]?.text).toContain('zotero_fulltext');
    expect(blocks[1]?.resource?.mimeType).toBe('application/pdf');
    expect(blocks[1]?.resource?.uri).toBe(`zotero://group/6767052/items/${ATTACHMENT}/rodio-2023.pdf`);
    // The embedded bytes are the file's bytes, not a description of them.
    expect(Uint8Array.from(atob(blocks[1]?.resource?.blob ?? ''), (char) => char.charCodeAt(0))).toEqual(PDF_BYTES);
    expect(await bucket().head(OBJECT_KEY)).not.toBeNull();
  });

  it('attaches nothing unless inline is asked for', async () => {
    stubAttachment(pdfResponse);

    const result = await run({ attachmentKey: ATTACHMENT });

    expect(typeof result).toBe('string');
  });

  it('attaches a stored copy without downloading it again', async () => {
    stubAttachment(pdfResponse);
    await run({ attachmentKey: ATTACHMENT });
    stubAttachment(pdfResponse);

    const blocks = (await run({ attachmentKey: ATTACHMENT, inline: true })) as unknown as Array<{
      type: string;
      resource?: { blob: string };
    }>;

    expect(calls.some((call) => call.url.pathname.endsWith('/file'))).toBe(false);
    expect(blocks.map((block) => block.type)).toEqual(['text', 'resource']);
    expect(blocks[1]?.resource?.blob).toBe(btoa(String.fromCharCode(...PDF_BYTES)));
  });

  it('stores a PDF over the inline limit and says why it is not attached, instead of embedding it', async () => {
    const big = new Uint8Array(MAX_INLINE_PDF_BYTES + 1);
    big.set(PDF_BYTES);
    stubAttachment(() => new Response(big, { headers: { 'content-type': 'application/pdf' } }));

    const result = await run({ attachmentKey: ATTACHMENT, inline: true });

    expect(typeof result).toBe('string');
    expect(result as string).toContain('Not attached');
    expect(result as string).toContain('8 MB inline limit');
    expect((await bucket().head(OBJECT_KEY))?.size).toBe(big.byteLength);
  });

  it('does not read a stored copy over the inline limit just to refuse to attach it', async () => {
    const big = new Uint8Array(MAX_INLINE_PDF_BYTES + 1);
    big.set(PDF_BYTES);
    await bucket().put(OBJECT_KEY, big, { httpMetadata: { contentType: 'application/pdf' } });
    stubAttachment(pdfResponse);

    const result = await run({ attachmentKey: ATTACHMENT, inline: true });

    expect(typeof result).toBe('string');
    expect(result as string).toContain('Not attached');
    expect(calls.some((call) => call.url.pathname.endsWith('/file'))).toBe(false);
  });

  it('round-trips the stored object through R2 byte for byte', async () => {
    stubAttachment(pdfResponse);

    await run({ attachmentKey: ATTACHMENT });

    const object = await bucket().get(OBJECT_KEY);
    expect(object).not.toBeNull();
    expect(object?.size).toBe(PDF_BYTES.byteLength);
    expect(object?.httpMetadata?.contentType).toBe('application/pdf');
    const stored = new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0));
    expect(stored).toEqual(PDF_BYTES);
  });

  it('refuses a 404 with the no-stored-file message', async () => {
    stubAttachment(() => new Response('not found', { status: 404 }));

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('has no stored file in Zotero (404)');
    expect(message).toContain('link rather than a stored file');
    expect(await bucket().head(OBJECT_KEY)).toBeNull();
  });

  it('refuses a 403 as a missing file-read permission, not as an empty body', async () => {
    stubAttachment(() => new Response('forbidden', { status: 403 }));

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('(403)');
    expect(message).toContain('lacks file read access');
    expect(calls.at(-1)?.url.pathname).toBe(`${DEFAULT_LIBRARY}/items/${ATTACHMENT}/file`);
  });

  it('refuses a non-PDF attachment from the record, before any download', async () => {
    stubAttachment(pdfResponse, { contentType: 'text/plain' });

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('415');
    expect(message).toContain('"text/plain"');
    expect(message).toContain('not a PDF');
    expect(calls).toHaveLength(1);
  });

  it('refuses a file served with a non-PDF content type', async () => {
    stubAttachment(() => new Response('plain text', { headers: { 'content-type': 'text/plain' } }));

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('415');
    expect(message).toContain('"text/plain"');
    expect(await bucket().head(OBJECT_KEY)).toBeNull();
  });

  it('refuses a body declaring Content-Length over the cap without buffering it', async () => {
    // A body that never ends: if the refusal waited for the bytes, this would
    // hang until the test timed out, and the pull count would run away.
    const chunk = new Uint8Array(64 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    stubAttachment(() => {
      const response = new Response(body, { headers: { 'content-type': 'application/pdf' } });
      // Set after construction: workerd's Response drops a caller-supplied
      // Content-Length when the body is a stream.
      response.headers.set('content-length', String(MAX_FILE_BYTES + 1));
      return response;
    });

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('declares');
    expect(message).toContain('50 MB');
    expect(message).toContain('Nothing was downloaded');
    // One chunk may be pulled eagerly to fill the stream queue; nothing is drained.
    expect(pulled).toBeLessThan(4);
    expect(await bucket().head(OBJECT_KEY)).toBeNull();
  });

  it('refuses bytes that do not start with %PDF- whatever their label', async () => {
    stubAttachment(() => new Response('this is not a pdf', { headers: { 'content-type': 'application/pdf' } }));

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('%PDF-');
    expect(message).toContain('not a PDF');
    expect(await bucket().head(OBJECT_KEY)).toBeNull();
  });

  it('refuses a linked file, which Zotero does not store', async () => {
    stubAttachment(pdfResponse, { linkMode: 'linked_file' });

    const message = await rejection(run({ attachmentKey: ATTACHMENT }));

    expect(message).toContain('linked_file');
    expect(message).toContain('only a link');
    expect(calls).toHaveLength(1);
  });

  it('refuses a key that is not an attachment, pointing at zotero_list_children', async () => {
    stubFetch(() =>
      Response.json({ key: 'XAAY76XG', version: 1, data: { key: 'XAAY76XG', itemType: 'journalArticle' } }),
    );

    const message = await rejection(run({ attachmentKey: 'XAAY76XG' }));

    expect(message).toContain('not an attachment');
    expect(message).toContain('zotero_list_children');
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Case 22: two tenants that both reach one shared group download the same
// attachment. A shared `pdfs/<type>-<id>/...` key would let either overwrite
// the other's copy, and the key returned to one caller would name a path the
// other can guess. Tenant copies are namespaced; single-tenant keys above
// deliberately keep their old shape, because that is what existing callers
// retrieve.
// ---------------------------------------------------------------------------

describe('tenant object keys', () => {
  const SHARED_GROUP = '222';

  function tenantAccess(tenantId: string): ZoteroAccess {
    return {
      mode: 'tenant',
      apiKey: `${tenantId}-key`,
      tenantId,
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

  const downloadAs = async (tenantId: string) =>
    asText(
      await tool('zotero_download_pdf').run(
        env as unknown as McpCoreEnv,
        { attachmentKey: ATTACHMENT, library: SHARED_GROUP },
        undefined,
        tenantAccess(tenantId),
      ),
    );

  it('stores two tenants’ copies of one attachment under different tenant prefixes', async () => {
    stubAttachment(pdfResponse);

    const first = await downloadAs('tenant-a');
    const second = await downloadAs('tenant-b');

    const keyA = `tenants/tenant-a/pdfs/group-${SHARED_GROUP}/${ATTACHMENT}/rodio-2023.pdf`;
    const keyB = `tenants/tenant-b/pdfs/group-${SHARED_GROUP}/${ATTACHMENT}/rodio-2023.pdf`;

    expect(first).toContain(`Object key: ${keyA}`);
    expect(first).not.toContain('tenant-b');
    expect(second).toContain(`Object key: ${keyB}`);
    expect(second).not.toContain('tenant-a');

    expect(await bucket().head(keyA)).not.toBeNull();
    expect(await bucket().head(keyB)).not.toBeNull();
  });
});
