/**
 * zotero-mcp — a Zotero library over MCP, for clients that can only reach a
 * public HTTPS endpoint (Claude Duet, claude.ai custom connectors).
 *
 * Routes:
 *   GET  /health   liveness; reports the library only to an authenticated caller
 *   POST /mcp      MCP (JSON-RPC 2.0, Streamable HTTP, stateless)
 *
 * With `TENANCY_MODE=off` (the default) auth is the deployment's
 * `MCP_AUTH_TOKEN` and the library is the configured default. With
 * `TENANCY_MODE=on` every request is authenticated to a tenant principal by
 * `src/principal.ts`, and the deployment token authenticates nothing.
 */

import { handleMcpPost, methodNotAllowed } from './mcp';
import {
  authorized,
  authorizeTenantRequest,
  type GateOutcome,
  type TenancyMode,
  tenancyMode,
  unauthorized,
} from './principal';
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

function serverError(failure: unknown): Response {
  const message = failure instanceof Error ? failure.message : String(failure);
  return new Response(JSON.stringify({ error: `Server misconfigured: ${message}` }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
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

    // An unrecognised mode is a misconfiguration, never a silent fallback to
    // single-tenant: that would re-enable the shared token and key on a tenant
    // deployment. Fail closed, before any route answers.
    let mode: TenancyMode;
    try {
      mode = tenancyMode(env);
    } catch (failure) {
      return serverError(failure);
    }

    if (url.pathname === '/health') {
      const payload: Record<string, unknown> = { ok: true, service: 'zotero-mcp', tools: toolCatalog().length };
      // Which library this endpoint serves is reported only to an authenticated
      // caller: the write-verification script relies on it to refuse a shared
      // group library, and an anonymous caller has no business knowing it.
      // In tenant mode there is no deployment library to report, and the shared
      // token must not authenticate, so /health stays liveness only.
      if (mode === 'off' && (await authorized(request, env))) {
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

    if (mode === 'on') {
      let gate: GateOutcome;
      try {
        gate = await authorizeTenantRequest(request, env);
      } catch (failure) {
        return serverError(failure);
      }
      if (!gate.ok) return gate.response;
      if (request.method === 'POST') return handleMcpPost(request, env, gate.access);
      return methodNotAllowed();
    }

    if (!env.MCP_AUTH_TOKEN) {
      // Fail closed and loudly: an unset token must never mean "open to the world".
      return serverError(new Error('MCP_AUTH_TOKEN is not set'));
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
