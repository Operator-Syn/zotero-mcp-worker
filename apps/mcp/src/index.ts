/**
 * zotero-mcp — a Zotero library over MCP, for clients that can only reach a
 * public HTTPS endpoint (Claude Duet, claude.ai custom connectors).
 *
 * Routes:
 *   GET  /health   liveness; reports the library only to an authenticated caller
 *   POST /mcp      MCP (JSON-RPC 2.0, Streamable HTTP, stateless)
 *
 * Auth: `Authorization: Bearer <MCP_AUTH_TOKEN>` (or x-api-key / x-auth-token).
 */

import { handleMcpPost, methodNotAllowed } from './mcp';
import { toolCatalog } from './tools';

/**
 * The canonical public hostname. Everything reaching the production
 * workers.dev hostname is redirected here so there is one endpoint to point a
 * client at, one set of docs, and no second surface to keep in step.
 * Preview URLs (`<version>-<worker>.<subdomain>.workers.dev`) are deliberately
 * NOT redirected: they exist to exercise a version before it is promoted.
 */
const CANONICAL_HOST = 'zotero-mcp.syn-forge.com';
const PRODUCTION_WORKERS_HOST = 'zotero-mcp.johnronanbeira100404.workers.dev';
const BEARER_PREFIX = /^bearer\s+/i;

function presentedToken(request: Request): string | null {
  const authorization = request.headers.get('authorization');
  if (authorization && BEARER_PREFIX.test(authorization)) {
    return authorization.replace(BEARER_PREFIX, '').trim();
  }
  const apiKey = request.headers.get('x-api-key');
  if (apiKey) return apiKey.trim();
  const authToken = request.headers.get('x-auth-token');
  if (authToken) return authToken.trim();
  return null;
}

async function digest(value: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(value);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** Constant-time comparison: comparing digests avoids leaking length and prefix. */
async function tokensMatch(presented: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(presented), digest(expected)]);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  if (!env.MCP_AUTH_TOKEN) return false;
  const token = presentedToken(request);
  if (token === null || token === '') return false;
  return tokensMatch(token, env.MCP_AUTH_TOKEN);
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized: send a valid bearer token' }), {
    status: 401,
    headers: { 'WWW-Authenticate': 'Bearer realm="zotero-mcp"', 'Content-Type': 'application/json' },
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // One canonical endpoint: the production workers.dev hostname 308s to the
    // custom domain, preserving method and body for POSTs. A 308 rather than a
    // 301 because an MCP client may still be configured with the old URL.
    if (url.hostname === PRODUCTION_WORKERS_HOST) {
      const target = new URL(url.toString());
      target.hostname = CANONICAL_HOST;
      return Response.redirect(target.toString(), 308);
    }

    // Spec: reject a foreign Origin to defeat DNS-rebinding style abuse. Server-to-
    // server callers send no Origin; a browser may only call the endpoint it is on.
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== url.origin) {
      return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/health') {
      const payload: Record<string, unknown> = { ok: true, service: 'zotero-mcp', tools: toolCatalog().length };
      // Which library this endpoint serves is reported only to an authenticated
      // caller: the write-verification script relies on it to refuse a shared
      // group library, and an anonymous caller has no business knowing it.
      if (await authorized(request, env)) {
        payload.library = { type: env.ZOTERO_LIBRARY_TYPE, id: env.ZOTERO_LIBRARY_ID };
      }
      return Response.json(payload);
    }

    if (url.pathname !== '/mcp') {
      return new Response(JSON.stringify({ error: 'Not found. The MCP endpoint is /mcp' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (!env.MCP_AUTH_TOKEN) {
      // Fail closed and loudly: an unset token must never mean "open to the world".
      return new Response(JSON.stringify({ error: 'Server misconfigured: MCP_AUTH_TOKEN is not set' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (!(await authorized(request, env))) {
      return unauthorized();
    }

    if (request.method === 'POST') {
      return handleMcpPost(request, env);
    }

    return methodNotAllowed();
  },
} satisfies ExportedHandler<Env>;
