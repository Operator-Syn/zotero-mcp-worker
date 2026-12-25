import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { clearLibraryCache } from '@zmcp/mcp-core';
import type { Authenticator } from '../src/auth';
import { DirectoryObjectStore } from '../src/object-store';
import { createHandler, listen } from '../src/server';
import { configFor, oauthConfigFor, TOKEN, withTempDir } from './helpers';

const AUTH = { authorization: `Bearer ${TOKEN}`, host: 'localhost:8765', 'content-type': 'application/json' };
const LIBRARY = { ZOTERO_LIBRARY_TYPE: 'group', ZOTERO_LIBRARY_ID: '6767052' };
const PDF = new TextEncoder().encode('%PDF-1.7\n% fixture, not a real document\n%%EOF\n');

const rpc = (method: string, params: Record<string, unknown> = {}, id = 1) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params });
const post = (body: string, headers: Record<string, string> = AUTH, path = '/mcp') =>
  new Request(`http://localhost:8765${path}`, { method: 'POST', headers, body });

interface ToolResult {
  isError: boolean;
  content: Array<{ type: string; text?: string }>;
}

async function callTool(handler: (r: Request) => Promise<Response>, name: string, args: Record<string, unknown>) {
  const response = await handler(post(rpc('tools/call', { name, arguments: args })));
  const body = (await response.json()) as { result?: ToolResult; error?: { message: string } };
  return { status: response.status, result: body.result, error: body.error };
}

const originalFetch = globalThis.fetch;
let upstream: Array<{ method: string; url: URL }> = [];

/** Stubs the network: Zotero and the renderer are the only upstreams, and neither is ever really called. */
function stubNetwork(handler: (url: URL, init?: RequestInit) => Response): void {
  upstream = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    upstream.push({ method: init?.method ?? 'GET', url });
    return handler(url, init);
  }) as typeof fetch;
}

beforeEach(() => {
  clearLibraryCache();
  upstream = [];
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function withHandler<T>(
  env: Record<string, string | undefined>,
  run: (handler: (r: Request) => Promise<Response>, dir: string, store: DirectoryObjectStore) => Promise<T>,
  authenticator?: Authenticator,
): Promise<T> {
  return withTempDir(async (dir) => {
    const store = await DirectoryObjectStore.open(join(dir, 'store'));
    return run(createHandler({ config: configFor(env), store, authenticator, log: () => {} }), dir, store);
  });
}

describe('the door', () => {
  it('serves the same twenty tools the core defines', async () =>
    withHandler(LIBRARY, async (handler) => {
      const response = await handler(post(rpc('tools/list')));
      const body = (await response.json()) as { result: { tools: Array<{ name: string }> } };
      expect(response.status).toBe(200);
      expect(body.result.tools.length).toBe(20);
      expect(body.result.tools.map((t) => t.name)).toContain('zotero_search');
      expect(body.result.tools.map((t) => t.name)).toContain('zotero_pdf_pages');
    }));

  it('answers initialize', async () =>
    withHandler({}, async (handler) => {
      const body = (await (await handler(post(rpc('initialize', { protocolVersion: '2025-11-25' })))).json()) as {
        result: { serverInfo: { name: string } };
      };
      expect(body.result.serverInfo.name).toBe('zotero-mcp');
    }));

  it('answers 401 with one body whatever is wrong, and never repeats the token', async () =>
    withHandler({}, async (handler) => {
      const attempts = [
        post(rpc('tools/list'), { host: 'localhost:8765' }),
        post(rpc('tools/list'), { host: 'localhost:8765', authorization: 'Bearer nope' }),
        post(rpc('tools/list'), { host: 'localhost:8765', authorization: `Bearer ${TOKEN}x` }),
        new Request('http://localhost:8765/mcp', { headers: { host: 'localhost:8765' } }),
        new Request('http://localhost:8765/anything-else', { headers: { host: 'localhost:8765' } }),
      ];
      const bodies = new Set<string>();
      for (const request of attempts) {
        const response = await handler(request);
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe('Bearer realm="eisora"');
        bodies.add(await response.text());
      }
      expect([...bodies]).toEqual(['{"error":"Unauthorized"}']);
    }));

  it('serves /health with no credential and reveals nothing about the deployment', async () =>
    withHandler({}, async (handler) => {
      const response = await handler(
        new Request('http://localhost:8765/health', { headers: { host: 'localhost:8765' } }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }));

  it('answers 405 to GET /mcp and 404 to an unknown path, for the authenticated only', async () =>
    withHandler({}, async (handler) => {
      const wrongMethod = await handler(new Request('http://localhost:8765/mcp', { headers: AUTH }));
      expect(wrongMethod.status).toBe(405);
      expect(wrongMethod.headers.get('allow')).toBe('POST');
      expect(wrongMethod.headers.get('cache-control')).toBe('no-store');
      expect(wrongMethod.headers.get('x-content-type-options')).toBe('nosniff');
      const unknown = await handler(new Request('http://localhost:8765/nope', { headers: AUTH }));
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get('cache-control')).toBe('no-store');
    }));

  it('refuses a rebinding Host or a foreign Origin with 403 before looking at the token', async () =>
    withHandler({}, async (handler) => {
      const rebound = await handler(post(rpc('tools/list'), { ...AUTH, host: 'evil.example:8765' }));
      expect(rebound.status).toBe(403);
      const foreign = await handler(post(rpc('tools/list'), { ...AUTH, origin: 'https://evil.example' }));
      expect(foreign.status).toBe(403);
      const health = await handler(new Request('http://x/health', { headers: { host: 'evil.example' } }));
      expect(health.status).toBe(403);
    }));

  it('answers to a configured public host name behind a reverse proxy', async () =>
    withHandler({ ALLOWED_HOSTS: 'mcp.example.com' }, async (handler) => {
      const response = await handler(
        post(rpc('tools/list'), { ...AUTH, host: 'mcp.example.com', origin: 'https://mcp.example.com' }),
      );
      expect(response.status).toBe(200);
    }));

  it('bounds the body: declared and streamed', async () =>
    withHandler({ MAX_BODY_BYTES: '2048' }, async (handler) => {
      const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(4000) } });
      const declared = await handler(post(big, { ...AUTH, 'content-length': String(big.length) }));
      expect(declared.status).toBe(413);

      // No Content-Length: a stream the sender never declared.
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('x'.repeat(1000)));
        },
      });
      const streamed = await handler(
        new Request('http://localhost:8765/mcp', {
          method: 'POST',
          headers: AUTH,
          body: stream,
          duplex: 'half',
        } as RequestInit),
      );
      expect(streamed.status).toBe(413);

      const small = await handler(post(rpc('ping')));
      expect(small.status).toBe(200);
    }));

  it('fails closed when the authenticator itself breaks', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const broken = createHandler({
        config: configFor(),
        store,
        log: () => {},
        authenticator: {
          authenticate: async () => {
            throw new Error('boom');
          },
        },
      });
      // No tool runs and no body is read: the request never gets past the door.
      await expect(broken(post(rpc('ping')))).rejects.toThrow('boom');
    }));
});

describe('the authentication seam', () => {
  it('lets a different Authenticator replace the bearer check without touching the rest', async () => {
    const seen: string[] = [];
    const custom: Authenticator = {
      authenticate: async (request) => {
        seen.push(request.headers.get('x-demo') ?? '');
        return request.headers.get('x-demo') === 'open-sesame'
          ? { allowed: true }
          : {
              allowed: false,
              challenge: 'Bearer resource_metadata="https://example.test/.well-known/oauth-protected-resource"',
            };
      },
    };
    await withHandler(
      {},
      async (handler) => {
        const denied = await handler(
          post(rpc('tools/list'), { host: 'localhost:8765', authorization: `Bearer ${TOKEN}` }),
        );
        expect(denied.status).toBe(401);
        expect(denied.headers.get('www-authenticate')).toContain('resource_metadata');
        const allowed = await handler(post(rpc('tools/list'), { host: 'localhost:8765', 'x-demo': 'open-sesame' }));
        expect(allowed.status).toBe(200);
      },
      custom,
    );
    expect(seen.length).toBe(2);
  });

  describe('routes an Authenticator serves itself', () => {
    const calls: string[] = [];
    const withRoutes: Authenticator = {
      authenticate: async () => ({ allowed: false, challenge: 'Bearer realm="demo"' }),
      serve: async (request) => {
        const { pathname } = new URL(request.url);
        calls.push(`${request.method} ${pathname}`);
        if (pathname === '/sign-in')
          return new Response('<p>sign in</p>', { headers: { 'content-type': 'text/html' } });
        if (pathname === '/cached') return new Response('x', { headers: { 'cache-control': 'max-age=60' } });
        if (pathname === '/redirect') return Response.redirect('https://example.test/next', 302);
        if (pathname === '/broken') throw new Error('boom');
        return null;
      },
    };
    const get = (path: string, headers: Record<string, string> = { host: 'localhost:8765' }) =>
      new Request(`http://localhost:8765${path}`, { headers });

    it('answers them before authentication, and anything it does not own still gets the one 401', async () => {
      calls.length = 0;
      await withHandler(
        {},
        async (handler) => {
          const page = await handler(get('/sign-in'));
          expect(page.status).toBe(200);
          expect(await page.text()).toBe('<p>sign in</p>');
          const unowned = await handler(get('/mcp'));
          expect(unowned.status).toBe(401);
          expect(unowned.headers.get('www-authenticate')).toBe('Bearer realm="demo"');
          expect((await handler(get('/nothing-here'))).status).toBe(401);
        },
        withRoutes,
      );
      expect(calls).toEqual(['GET /sign-in', 'GET /mcp', 'GET /nothing-here']);
    });

    it('adds the security headers it did not set, and keeps the ones it did', async () =>
      withHandler(
        {},
        async (handler) => {
          const page = await handler(get('/sign-in'));
          expect(page.headers.get('cache-control')).toBe('no-store');
          expect(page.headers.get('x-content-type-options')).toBe('nosniff');
          expect(page.headers.get('content-type')).toBe('text/html');
          const cached = await handler(get('/cached'));
          expect(cached.headers.get('cache-control')).toBe('max-age=60');
          expect(cached.headers.get('x-content-type-options')).toBe('nosniff');
        },
        withRoutes,
      ));

    it('passes a redirect through whole, though a redirect response has immutable headers', async () =>
      withHandler(
        {},
        async (handler) => {
          const redirect = await handler(get('/redirect'));
          expect(redirect.status).toBe(302);
          expect(redirect.headers.get('location')).toBe('https://example.test/next');
          expect(redirect.headers.get('cache-control')).toBe('no-store');
        },
        withRoutes,
      ));

    it('is never reached by a request the Host or Origin check refused', async () => {
      calls.length = 0;
      await withHandler(
        {},
        async (handler) => {
          expect((await handler(get('/sign-in', { host: 'evil.example:8765' }))).status).toBe(403);
          expect(
            (await handler(get('/sign-in', { host: 'localhost:8765', origin: 'https://evil.example' }))).status,
          ).toBe(403);
        },
        withRoutes,
      );
      expect(calls).toEqual([]);
    });

    it('leaves /health alone and does not ask the authenticator about it', async () => {
      calls.length = 0;
      await withHandler(
        {},
        async (handler) => {
          expect((await handler(get('/health'))).status).toBe(200);
        },
        withRoutes,
      );
      expect(calls).toEqual([]);
    });

    it('fails closed when serving breaks: the error surfaces and no tool runs', async () =>
      withHandler(
        {},
        async (handler) => {
          await expect(handler(get('/broken'))).rejects.toThrow('boom');
        },
        withRoutes,
      ));

    it('is optional: the bearer authenticator serves nothing, so every path still needs the token', async () =>
      withHandler({}, async (handler) => {
        expect((await handler(get('/sign-in'))).status).toBe(401);
        expect((await handler(get('/.well-known/oauth-authorization-server'))).status).toBe(401);
      }));
  });

  it('will not build a handler for a configuration that has no static token and no Authenticator to stand in for it', () => {
    expect(() => createHandler({ config: oauthConfigFor(), store: {} as DirectoryObjectStore })).toThrow(
      /Authenticator/,
    );
  });
});

describe('Zotero writes', () => {
  const create = { items: [{ itemType: 'book', title: 'A book' }] };

  it('are refused by default and never reach Zotero', async () =>
    withHandler(LIBRARY, async (handler) => {
      stubNetwork(() => new Response('{}', { status: 500 }));
      const { result } = await callTool(handler, 'zotero_create_item', create);
      expect(result?.isError).toBe(true);
      expect(result?.content[0]?.text ?? '').toMatch(/disabled|not enabled|off|ZOTERO_WRITE_ENABLED/i);
      expect(upstream.filter((call) => call.method !== 'GET')).toEqual([]);
    }));

  it('are refused when the variable is absent, not just when it says false', async () =>
    withHandler({ ...LIBRARY, ZOTERO_WRITE_ENABLED: undefined }, async (handler) => {
      stubNetwork(() => new Response('{}', { status: 500 }));
      const { result } = await callTool(handler, 'zotero_trash_item', { keys: ['ABCD1234'] });
      expect(result?.isError).toBe(true);
      expect(upstream.length).toBe(0);
    }));

  it('reach Zotero once the operator opts in', async () =>
    withHandler({ ...LIBRARY, ZOTERO_WRITE_ENABLED: 'true' }, async (handler) => {
      stubNetwork((url) =>
        url.pathname.includes('/items') && upstream.at(-1)?.method === 'POST'
          ? Response.json({
              successful: { '0': { key: 'NEWKEY01', version: 1, data: { key: 'NEWKEY01', version: 1 } } },
              success: { '0': 'NEWKEY01' },
              unchanged: {},
              failed: {},
            })
          : Response.json([]),
      );
      await callTool(handler, 'zotero_create_item', create);
      expect(upstream.some((call) => call.method === 'POST' && call.url.hostname === 'api.zotero.org')).toBe(true);
    }));
});

describe('PDF copies and the renderer', () => {
  const attachment = (url: URL) =>
    url.pathname.endsWith('/file')
      ? new Response(PDF, { headers: { 'content-type': 'application/pdf' } })
      : Response.json({
          key: 'ATTCH123',
          version: 1,
          data: {
            key: 'ATTCH123',
            itemType: 'attachment',
            filename: 'paper.pdf',
            contentType: 'application/pdf',
            linkMode: 'imported_file',
          },
        });

  it('stores a downloaded PDF in the local directory and serves the second request from it', async () =>
    withHandler(LIBRARY, async (handler, _dir, store) => {
      stubNetwork(attachment);
      const first = await callTool(handler, 'zotero_download_pdf', { attachmentKey: 'ATTCH123' });
      expect(first.result?.isError).toBe(false);
      expect(first.result?.content[0]?.text).toContain('Object key: pdfs/group-6767052/ATTCH123/paper.pdf');
      expect((await store.head('pdfs/group-6767052/ATTCH123/paper.pdf'))?.size).toBe(PDF.byteLength);

      const calls = upstream.length;
      await callTool(handler, 'zotero_download_pdf', { attachmentKey: 'ATTCH123' });
      expect(upstream.length).toBe(calls + 1); // only the record is read again, not the file
    }));

  it('attaches no download link: this host does not make them', async () =>
    withHandler(LIBRARY, async (handler) => {
      stubNetwork(attachment);
      const { result } = await callTool(handler, 'zotero_download_pdf', { attachmentKey: 'ATTCH123' });
      expect(JSON.stringify(result)).not.toMatch(/https?:\/\/(?!api\.zotero)/);
    }));

  it('says rendering is not configured without a renderer, and the other tools keep working', async () =>
    withHandler(LIBRARY, async (handler) => {
      stubNetwork(attachment);
      const pages = await callTool(handler, 'zotero_pdf_pages', { attachmentKey: 'ATTCH123' });
      expect(pages.result?.isError).toBe(true);
      expect(pages.result?.content[0]?.text).toContain('not configured');

      const download = await callTool(handler, 'zotero_download_pdf', { attachmentKey: 'ATTCH123' });
      expect(download.result?.isError).toBe(false);
      const list = await handler(post(rpc('tools/list')));
      expect(list.status).toBe(200);
    }));

  it('renders through RENDER_URL over plain http with the token header, and keeps the page on disk', async () =>
    withHandler(
      { ...LIBRARY, RENDER_URL: 'http://render:8000/', RENDER_TOKEN: 'render-secret-for-the-test-0000000000' },
      async (handler, _dir, store) => {
        const seen: { renderToken: string | null } = { renderToken: null };
        stubNetwork((url, init) => {
          if (url.hostname === 'render') {
            seen.renderToken = new Headers(init?.headers).get('x-render-token');
            return Response.json({
              pageCount: 3,
              rendered: [{ page: 1, width: 10, height: 12, pngBase64: Buffer.from('png-bytes').toString('base64') }],
            });
          }
          return attachment(url);
        });
        const { result } = await callTool(handler, 'zotero_pdf_pages', { attachmentKey: 'ATTCH123' });
        expect(result?.isError).toBe(false);
        expect(upstream.find((call) => call.url.hostname === 'render')?.url.href).toBe('http://render:8000/render');
        expect(seen.renderToken).toBe('render-secret-for-the-test-0000000000');
        const stored = await store.list({ prefix: 'pdfs/group-6767052/ATTCH123/pages/' });
        expect(stored.objects.length).toBe(1);
      },
    ));
});

describe('the request signal', () => {
  it('reaches the core and the upstream fetch, so an aborted call stops waiting on Zotero', async () =>
    withHandler(LIBRARY, async (handler) => {
      let sawSignal: AbortSignal | undefined;
      globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
        sawSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const request = new Request('http://localhost:8765/mcp', {
        method: 'POST',
        headers: AUTH,
        body: rpc('tools/call', { name: 'zotero_search', arguments: { query: 'anything' } }),
        signal: controller.signal,
      });
      const pending = handler(request);
      await Bun.sleep(20);
      controller.abort();
      const response = await pending;
      expect(sawSignal?.aborted).toBe(true);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result?: ToolResult };
      expect(body.result?.isError).toBe(true);
    }));
});

describe('over a real socket', () => {
  it('listens on loopback, answers, and stops', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const server = listen({ config: configFor(), store, log: () => {} }, { port: 0 });
      try {
        expect(server.hostname).toBe('127.0.0.1');
        const base = `http://127.0.0.1:${server.port}`;
        const denied = await fetch(`${base}/mcp`, { method: 'POST', body: rpc('tools/list') });
        expect(denied.status).toBe(401);
        const ok = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: rpc('tools/list'),
        });
        expect(((await ok.json()) as { result: { tools: unknown[] } }).result.tools.length).toBe(20);
        const rebound = await fetch(`${base}/health`, { headers: { host: 'evil.example' } });
        expect(rebound.status).toBe(403);
      } finally {
        await server.stop();
      }
    }));

  it('answers an oversized body with the documented JSON 413, declared or chunked, after the guard and the token', async () =>
    withTempDir(async (dir) => {
      const store = await DirectoryObjectStore.open(join(dir, 'store'));
      const server = listen({ config: configFor({ MAX_BODY_BYTES: '2048' }), store, log: () => {} }, { port: 0 });
      const base = `http://127.0.0.1:${server.port}`;
      const chunked = (total: number) => {
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= total) return controller.close();
            const size = Math.min(4096, total - sent);
            sent += size;
            controller.enqueue(new Uint8Array(size));
          },
        });
      };
      const post = (body: string | Uint8Array | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
        fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
          body,
          duplex: 'half',
        } as RequestInit);
      try {
        for (const body of [new Uint8Array(5000), chunked(5000)]) {
          const response = await post(body);
          expect(response.status).toBe(413);
          expect(response.headers.get('content-type')).toContain('application/json');
          expect(await response.json()).toEqual({ error: 'Request body is larger than 2048 bytes' });
        }
        // The guard and the token are checked before a single byte of the body is read.
        const unauthenticated = await post(chunked(5000), { authorization: 'Bearer wrong' });
        expect(unauthenticated.status).toBe(401);
        expect(await unauthenticated.json()).toEqual({ error: 'Unauthorized' });
        const rebound = await post(chunked(5000), { host: 'evil.example' });
        expect(rebound.status).toBe(403);
        expect(await rebound.json()).toEqual({ error: 'Forbidden' });
        // And a body within the cap still works.
        const small = await post(rpc('ping'));
        expect(small.status).toBe(200);
      } finally {
        await server.stop();
      }
    }));
});
