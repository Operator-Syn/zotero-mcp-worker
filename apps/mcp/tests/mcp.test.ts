import { env, SELF } from 'cloudflare:test';
import { MAX_BATCH } from '@zmcp/mcp-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

/**
 * Protocol tests against the running Worker. The Zotero side is stubbed at the
 * global fetch boundary, so these assert our request/response handling and not
 * the library's contents.
 *
 * Host-dependent routing cannot be asserted through SELF: the pool rewrites the
 * request host to example.com, so every hostname comparison inside the Worker
 * sees the same value. Those cases call the handler directly with a real
 * Request instead, which preserves the URL passed in.
 */
const CTX = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const call = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env as unknown as Env, CTX);

const TOKEN = (env as unknown as { MCP_AUTH_TOKEN: string }).MCP_AUTH_TOKEN;
const ENDPOINT = 'https://example.com/mcp';
const MODERN = '2026-07-28';
const READ_TOOL_NAMES = [
  'zotero_search',
  'zotero_get_item',
  'zotero_citation',
  'zotero_fulltext',
  'zotero_collections',
  'zotero_tags',
  'zotero_libraries',
  'zotero_list_children',
  'zotero_get_note',
  'zotero_get_annotations',
  'zotero_download_pdf',
  'zotero_pdf_pages',
];
const META = { 'io.modelcontextprotocol/protocolVersion': MODERN };

const ITEM = {
  key: 'AAAABBBB',
  version: 1,
  data: {
    key: 'AAAABBBB',
    itemType: 'journalArticle',
    title: 'Federated Learning under Heterogeneous Client Availability',
    creators: [{ creatorType: 'author', firstName: 'Ana', lastName: 'Rodio' }],
    date: '2023-06-01',
    publicationTitle: 'IEEE INFOCOM',
    DOI: '10.1109/example',
    tags: [{ tag: 'Federated Learning' }],
    collections: [],
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Stub outbound HTTP; the handler sees the full URL and must answer. */
function mockUpstream(handler: (url: string) => Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return handler(url);
    }),
  );
}

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { headers: { 'Content-Type': 'application/json', ...headers } });
}

/**
 * Test-only JSON reader. A wrong shape must fail the assertion that consumes it,
 * so this stays permissive instead of duplicating the response types here.
 */
// biome-ignore lint/suspicious/noExplicitAny: assertions below pin the shape they read
async function readBody(response: Response): Promise<any> {
  return response.json();
}

function mockSearch(items: unknown[] = [ITEM], total = '1'): void {
  mockUpstream((url) =>
    url.includes('/items/top')
      ? json(items, { 'Total-Results': total })
      : json({ error: 'unexpected' }, { 'Total-Results': '0' }),
  );
}

function rpc(message: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify(message),
  });
}

function modernHeaders(method: string, name?: string): Record<string, string> {
  return {
    'MCP-Protocol-Version': MODERN,
    'Mcp-Method': method,
    ...(name === undefined ? {} : { 'Mcp-Name': name }),
  };
}

describe('auth and routing', () => {
  it('rejects a request with no token', async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
  });

  it('rejects a wrong token', async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
  });

  it('answers health without auth', async () => {
    const response = await SELF.fetch('https://example.com/health');
    expect(response.status).toBe(200);
    expect(await readBody(response)).toMatchObject({ ok: true, tools: 20 });
  });

  it('redirects the production workers.dev hostname to the canonical domain', async () => {
    const response = await call('https://zotero-mcp.johnronanbeira100404.workers.dev/mcp?x=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://zotero-mcp.syn-forge.com/mcp?x=1');
  });

  it('leaves the canonical hostname and preview URLs alone', async () => {
    const canonical = await call('https://zotero-mcp.syn-forge.com/health');
    expect(canonical.status).toBe(200);
    const preview = await call('https://abc123-zotero-mcp.johnronanbeira100404.workers.dev/health');
    expect(preview.status).toBe(200);
  });

  it('returns 405 for GET on the endpoint', async () => {
    const response = await SELF.fetch(ENDPOINT, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('rejects a foreign Origin', async () => {
    const response = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Origin: 'https://evil.example' });
    expect(response.status).toBe(403);
  });
});

describe('legacy era', () => {
  it('negotiates a legacy version on initialize', async () => {
    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    const body = await readBody(response);
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.serverInfo.name).toBe('zotero-mcp');
  });

  it('never answers initialize with a modern version', async () => {
    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: MODERN, capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    const body = await readBody(response);
    expect(body.result.protocolVersion).not.toBe(MODERN);
  });

  it('accepts a notification with 202 and no body', async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
  });

  it('returns -32601 for an unknown method', async () => {
    const response = await rpc({ jsonrpc: '2.0', id: 1, method: 'nope/nothing' });
    expect((await readBody(response)).error.code).toBe(-32601);
  });
});

describe('modern era', () => {
  it('answers server/discover with versions, serverInfo and cache hints', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: META } },
      modernHeaders('server/discover'),
    );
    const { result } = await readBody(response);
    expect(result.supportedVersions).toContain(MODERN);
    expect(result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('zotero-mcp');
    expect(result.resultType).toBe('complete');
    expect(typeof result.ttlMs).toBe('number');
    expect(result.cacheScope).toBe('private');
  });

  it('lists tools without an initialize handshake, with cache hints', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
      modernHeaders('tools/list'),
    );
    const { result } = await readBody(response);
    expect(result.tools).toHaveLength(20);
    expect(result.ttlMs).toBeGreaterThan(0);
    expect(['public', 'private']).toContain(result.cacheScope);
  });

  it('declares the twelve read tools as read-only, idempotent, closed-world operations', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
      modernHeaders('tools/list'),
    );
    const { result } = await readBody(response);
    const readTools = result.tools.filter((tool: { name: string }) => READ_TOOL_NAMES.includes(tool.name));
    expect(readTools).toHaveLength(12);
    for (const tool of result.tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
    for (const tool of readTools) {
      // The two that copy a file into the server's own bucket are honest about
      // writing to this Worker's storage, so they are not marked read-only.
      const copy = tool.name === 'zotero_download_pdf' || tool.name === 'zotero_pdf_pages';
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: !copy,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it('declares the eight write tools as not read-only, with destructive ones marked', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
      modernHeaders('tools/list'),
    );
    const { result } = await readBody(response);
    const writeTools = result.tools.filter((tool: { name: string }) => !READ_TOOL_NAMES.includes(tool.name));
    expect(writeTools).toHaveLength(8);
    for (const tool of writeTools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(false);
      expect(tool.annotations.openWorldHint, tool.name).toBe(false);
    }
    const destructive = writeTools
      .filter((tool: { annotations: { destructiveHint: boolean } }) => tool.annotations.destructiveHint)
      .map((tool: { name: string }) => tool.name)
      .sort();
    expect(destructive).toEqual([
      'zotero_delete_collection',
      'zotero_delete_item',
      'zotero_trash_item',
      'zotero_update_collection',
      'zotero_update_item',
    ]);
  });

  it('keeps the tool order stable across calls', async () => {
    const fetchNames = async (): Promise<string[]> => {
      const response = await rpc(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
        modernHeaders('tools/list'),
      );
      return ((await readBody(response)).result.tools as { name: string }[]).map((tool) => tool.name);
    };
    expect(await fetchNames()).toEqual(await fetchNames());
  });

  it('rejects a missing Mcp-Method header', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
      { 'MCP-Protocol-Version': MODERN },
    );
    expect(response.status).toBe(400);
    expect((await readBody(response)).error.code).toBe(-32020);
  });

  it('rejects a header/body version mismatch', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
      { 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Method': 'tools/list' },
    );
    expect(response.status).toBe(400);
    expect((await readBody(response)).error.code).toBe(-32020);
  });

  it('rejects a mismatched Mcp-Name', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'zotero_tags', arguments: {}, _meta: META } },
      modernHeaders('tools/call', 'zotero_search'),
    );
    expect(response.status).toBe(400);
    expect((await readBody(response)).error.code).toBe(-32020);
  });

  it('reports unsupported versions with the supported list', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { 'MCP-Protocol-Version': '1900-01-01', 'Mcp-Method': 'tools/list' },
    );
    const body = await readBody(response);
    expect(response.status).toBe(400);
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.supported).toContain(MODERN);
    expect(body.error.data.requested).toBe('1900-01-01');
  });

  it('returns 404 for an unknown method', async () => {
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'no/such/method', params: { _meta: META } },
      modernHeaders('no/such/method'),
    );
    expect(response.status).toBe(404);
    expect((await readBody(response)).error.code).toBe(-32601);
  });
});

describe('tool calls', () => {
  it('returns -32602 for an unknown tool', async () => {
    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    });
    expect((await readBody(response)).error.code).toBe(-32602);
  });

  it('searches and formats one line per item', async () => {
    mockSearch();
    const response = await rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'zotero_search', arguments: {}, _meta: META } },
      modernHeaders('tools/call', 'zotero_search'),
    );
    const { result } = await readBody(response);
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('AAAABBBB | Rodio, A. (2023) | Federated Learning');
  });

  it('reports a bad argument as a tool error the model can act on', async () => {
    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zotero_search', arguments: { limit: 900 } },
    });
    const { result } = await readBody(response);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"limit" must be between 1 and 50');
  });

  it('surfaces an upstream failure as a tool error, not a transport fault', async () => {
    mockUpstream(() => new Response('Forbidden', { status: 403 }));

    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zotero_search', arguments: {} },
    });
    const { result } = await readBody(response);
    expect(response.status).toBe(200);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('403');
  });

  it('says plainly when a search matches nothing', async () => {
    mockSearch([], '0');
    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zotero_search', arguments: { q: 'nothing at all' } },
    });
    const { result } = await readBody(response);
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('No items matched');
  });
});

/**
 * Issue #215: a batch dispatches every entry, so its length is bounded before any of them runs. The gate charges
 * per tool call (`gate.test.ts`); this is the bound on what one request may carry at all.
 */
describe('batch length', () => {
  const searchCall = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'zotero_search', arguments: {} },
  });
  const post = (body: unknown) =>
    SELF.fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });

  it('refuses a batch longer than the bound with 400 and -32600 before any tool runs', async () => {
    const upstream = vi.fn(async () => json([], { 'Total-Results': '0' }));
    vi.stubGlobal('fetch', upstream);

    const response = await post(Array.from({ length: MAX_BATCH + 1 }, (_, id) => searchCall(id)));

    expect(response.status).toBe(400);
    const body = await readBody(response);
    expect(body.error.code).toBe(-32600);
    expect(body.error.message).toContain(String(MAX_BATCH));
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers a batch of exactly the bound, one answer per entry', async () => {
    mockSearch([], '0');

    const response = await post(Array.from({ length: MAX_BATCH }, (_, id) => searchCall(id)));

    expect(response.status).toBe(200);
    expect(await readBody(response)).toHaveLength(MAX_BATCH);
  });

  it('keeps its answer for an empty batch', async () => {
    const response = await post([]);

    expect(response.status).toBe(400);
    expect((await readBody(response)).error).toMatchObject({ code: -32600, message: 'Invalid Request: empty batch' });
  });
});

/**
 * File bytes over the wire (issue #61). The tool functions are tested directly in `pdf.test.ts` and `pdf-pages.test.ts`;
 * this asserts what a client actually receives once `mcp.ts` has serialised the blocks: a `resource` with a base64 blob and
 * a MIME type for the whole PDF, and an image block after a caption for each page, with no error flag.
 */
describe('files in a tool result, as the client receives them', () => {
  const PDF = new TextEncoder().encode('%PDF-1.7\n% fixture\n%%EOF\n');
  const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const ATTACHMENT = 'WIRE0001';

  function stubFiles(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname === 'pdf-render.example') {
          return Response.json({
            pageCount: 3,
            rendered: [1, 2].map((page) => ({ page, width: 10, height: 20, pngBase64: PNG_BASE64 })),
          });
        }
        if (url.pathname.endsWith('/file')) {
          return new Response(PDF, { headers: { 'content-type': 'application/pdf' } });
        }
        return Response.json({
          key: ATTACHMENT,
          version: 1,
          data: {
            key: ATTACHMENT,
            itemType: 'attachment',
            filename: 'wire.pdf',
            contentType: 'application/pdf',
            linkMode: 'imported_file',
          },
        });
      }),
    );
  }

  it('sends the PDF as an embedded resource with its bytes and type, and no error flag', async () => {
    stubFiles();
    const response = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zotero_download_pdf', arguments: { attachmentKey: ATTACHMENT, inline: true } },
    });
    const { result } = await readBody(response);

    expect(result.isError).toBe(false);
    expect(result.content.map((block: { type: string }) => block.type)).toEqual(['text', 'resource']);
    expect(result.content[1].resource.mimeType).toBe('application/pdf');
    expect(typeof result.content[1].resource.uri).toBe('string');
    expect(atob(result.content[1].resource.blob)).toBe(new TextDecoder().decode(PDF));
  });

  it('sends several pages as captioned images over the modern protocol too', async () => {
    stubFiles();
    const response = await rpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'zotero_pdf_pages',
          arguments: { attachmentKey: ATTACHMENT, pages: '1,2', inline: true },
          _meta: META,
        },
      },
      modernHeaders('tools/call', 'zotero_pdf_pages'),
    );
    const { result } = await readBody(response);

    expect(result.isError).toBe(false);
    expect(result.resultType).toBe('complete');
    expect(result.content.map((block: { type: string }) => block.type)).toEqual([
      'text',
      'text',
      'image',
      'text',
      'image',
    ]);
    expect(result.content[2]).toEqual({ type: 'image', data: PNG_BASE64, mimeType: 'image/png' });
  });
});
