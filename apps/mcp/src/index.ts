/**
 * zotero-mcp — a Zotero library over MCP, for clients that can only reach a
 * public HTTPS endpoint (Claude Duet, claude.ai custom connectors).
 *
 * Routes:
 *   GET  /health          liveness; reports the library only to an authenticated caller
 *   POST /mcp             MCP (JSON-RPC 2.0, Streamable HTTP, stateless)
 *   POST /paypal/webhook  verified PayPal donations; the signature is the credential
 *   POST /kofi/webhook    Ko-fi donations; the body's verification token is the credential
 *   POST /kofi/code       derived redeem code for a Ko-fi payment; `KOFI_CODE_TOKEN` bearer
 *   POST /kofi/email/*    claim/settle the claim email's durable state; `KOFI_CODE_TOKEN` bearer
 *
 * With `TENANCY_MODE=off` (the default) auth is the deployment's
 * `MCP_AUTH_TOKEN` and the library is the configured default. With
 * `TENANCY_MODE=on` every request is authenticated to a tenant principal by
 * `src/principal.ts`, and the deployment token authenticates nothing.
 */

import {
  type OAuthResourceContext,
  OAuthResourceServer,
  type OAuthResourceTokenValidation,
} from '@cloudflare/workers-oauth-provider';
import { boostNotice, FileLinksRepository, UNSUBSCRIBE_PATH, usageDay, usageNotice } from '@zmcp/core';
import { handleMcpPost, methodNotAllowed, toolCatalog } from '@zmcp/mcp-core';
import { purgeDueAccountDeletions } from './account-deletion';
import { handleConnect } from './connect';
import { sweepExpiredInvoices } from './donation-expiry';
import { handleDonationWebhook } from './donations';
import { handleEmailUnsubscribe } from './email-unsubscribe';
import { FILE_LINK_ROUTE, fileLinkHost, handleFileLink } from './filelinks';
import {
  handleKofiCode,
  handleKofiEmailClaim,
  handleKofiEmailFailed,
  handleKofiEmailSent,
  handleKofiWebhook,
  KOFI_CODE_ROUTE,
  KOFI_EMAIL_CLAIM_ROUTE,
  KOFI_EMAIL_FAILED_ROUTE,
  KOFI_EMAIL_SENT_ROUTE,
  KOFI_WEBHOOK_ROUTE,
} from './kofi';
import { mailNotice } from './notice-mail';
import { handlePolicyNotice, POLICY_NOTICE_ROUTE } from './notices';
import { hostedPacingNote } from './pacing';
import {
  authorized,
  authorizeOAuthRequest,
  authorizeTenantRequest,
  type GateOutcome,
  isOAuthToken,
  type OAuthProps,
  presentedToken,
  type TenancyMode,
  tenancyMode,
  unauthorized,
} from './principal';

/**
 * Wrangler resolves a Durable Object `class_name` against the entry module's
 * exports, so both classes live in their own modules and are re-exported here:
 * `RenderGate` is the per-tenant admission cap, `RenderQueue` the global
 * ordering queue.
 */
export { RenderGate } from './rendergate';
export { RenderQueue } from './renderqueue';

/**
 * The canonical public hostname. Everything reaching the production
 * workers.dev hostname is redirected here so there is one endpoint to point a
 * client at, one set of docs, and no second surface to keep in step.
 * Preview URLs (`<version>-<worker>.<subdomain>.workers.dev`) are deliberately
 * NOT redirected: they exist to exercise a version before it is promoted.
 */
const CANONICAL_HOST = 'zotero-mcp.syn-forge.com';
const PRODUCTION_WORKERS_HOST = 'zotero-mcp.johnronanbeira100404.workers.dev';
const PROTECTED_RESOURCE_PREFIX = '/.well-known/oauth-protected-resource';

/**
 * The authorization server's RPC surface as the Service Binding exposes it.
 * `wrangler types` describes a service binding as `Fetcher`; the authorization
 * Worker is a `WorkerEntrypoint` whose `validateToken` is reachable over the
 * same stub, so the cast names what the runtime provides.
 */
type AuthBinding = {
  validateToken(resource: string, token: string): Promise<OAuthResourceTokenValidation<OAuthProps> | null>;
};

function serverError(failure: unknown): Response {
  const message = failure instanceof Error ? failure.message : String(failure);
  return new Response(JSON.stringify({ error: `Server misconfigured: ${message}` }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
  });
}

function notFound(): Response {
  return new Response(JSON.stringify({ error: 'Not found. The MCP endpoint is /mcp' }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * A render request holds two reservations through dispatch, because the
 * renderer call happens inside `handleMcpPost`: the global host slot taken
 * second, and the per-tenant admission slot taken first. `gate.renew` travels
 * as the host's `renewLease` hook, which `handleMcpPost` calls before each tool
 * entry and which fails the remaining batch closed rather than dispatching
 * them if a lease was lost; both releases belong in a `finally` so a thrown
 * tool still returns them, in reverse order. Each release is guarded on its
 * own: one failure must not skip the other, it is logged, and the alarm
 * reclaims after the TTL; a completed render must not become a 500.
 */
async function respondWithLease(
  gate: Extract<GateOutcome, { ok: true }>,
  respond: () => Promise<Response>,
): Promise<Response> {
  try {
    return await respond();
  } finally {
    if (gate.releaseHost !== undefined) {
      await gate.releaseHost().catch((failure) => {
        console.error('render host slot release failed; the alarm will reclaim it', failure);
      });
    }
    if (gate.release !== undefined) {
      await gate.release().catch((failure) => {
        console.error('render slot release failed; the alarm will reclaim it', failure);
      });
    }
  }
}

interface ResultBlock {
  type?: unknown;
  text?: unknown;
}

/** The first text block of a tool result that ran and succeeded, or null for anything else. */
function noticeTarget(payload: unknown): ResultBlock | null {
  for (const entry of Array.isArray(payload) ? payload : [payload]) {
    const result = (entry as { result?: { content?: unknown; isError?: unknown } } | null)?.result;
    if (typeof result !== 'object' || result === null || result.isError !== false) continue;
    if (!Array.isArray(result.content)) continue;
    const block = (result.content as ResultBlock[]).find((b) => b?.type === 'text' && typeof b.text === 'string');
    if (block !== undefined) return block;
  }
  return null;
}

/**
 * One notice rides the result that succeeded, as its own paragraph at the end of
 * the first text block: a boost that is running out if it has anything new to
 * say, otherwise the allowance threshold the charge crossed. One sentence, never
 * two — the family that did not speak records nothing, so it speaks on the next
 * call instead of crowding this one.
 *
 * The two notices that are a wall or a deadline — the allowance spent, the last
 * day of a boost — are also mailed, by `mailNotice`, after the sentence is in the
 * result. The sentence never depends on the mail.
 *
 * It is written after the tool ran, because the write is the announcement and a
 * refused or failed call must not spend it. A failed write is logged and the
 * call goes out unchanged.
 */
async function appendNotices(
  response: Response,
  gate: Extract<GateOutcome, { ok: true }>,
  env: Env,
): Promise<Response> {
  const charge = gate.charge;
  if (charge === undefined) return response;
  try {
    const payload: unknown = await response.clone().json();
    const block = noticeTarget(payload);
    if (block === null) return response;
    const spoken =
      (await boostNotice(env.DB, {
        tenantId: charge.tenantId,
        boostUntil: gate.boostUntil ?? null,
        now: charge.now,
      })) ??
      (await usageNotice(env.DB, {
        tenantId: charge.tenantId,
        day: usageDay(charge.now),
        used: charge.used,
        limit: charge.limit,
        resetAt: charge.resetAt,
        now: charge.now,
      }));
    if (spoken === null) return response;
    block.text = `${block.text}\n\n${spoken.text}`;
    // The sentence is already in the result, and is unconditional; the mail is the
    // extra for a wall or a deadline, and `mailNotice` never throws or waits on
    // anything the result depends on.
    await mailNotice(env, { tenantId: charge.tenantId, notice: spoken, resetAt: charge.resetAt });
    return Response.json(payload, { status: response.status });
  } catch (failure) {
    console.error('notice: could not announce, the result goes out without it', failure);
    return response;
  }
}

/** Both tenant credentials dispatch the same way: the call under its leases, then the notice. */
async function dispatchTenantPost(
  request: Request,
  env: Env,
  gate: Extract<GateOutcome, { ok: true }>,
): Promise<Response> {
  // The host carries the hosted pacing sentence as well as the link maker: only a metered caller has limits to be
  // told, so the deployment credential's `handleMcpPost` below passes no host and shows none. A render request's
  // admission renewal is a host hook, never a positional argument to the core.
  const host = {
    ...fileLinkHost(env),
    pacingNote: hostedPacingNote(),
    ...(gate.renew === undefined ? {} : { renewLease: gate.renew }),
  };
  const response = await respondWithLease(gate, () => handleMcpPost(request, env, gate.access, host));
  return appendNotices(response, gate, env);
}

/**
 * The protected resource, built per request because its identifier and issuer
 * are deployment vars. The library publishes the RFC 9728 metadata, answers an
 * unauthenticated request with the `401` challenge, validates the bearer over
 * `AUTH`, enforces the returned audience and expiry, and routes only `/mcp` to
 * the handler below.
 */
function resourceServer(env: Env): OAuthResourceServer<Env, OAuthProps> {
  return new OAuthResourceServer<Env, OAuthProps>({
    resourceMetadata: {
      resource: env.MCP_RESOURCE,
      authorization_servers: [env.AUTH_ISSUER],
    },
    // Advertised as `scopes_supported` and named in the `401`. Write scope is
    // requested per operation with `insufficientScope`, not advertised here.
    requiredScopes: ['zotero.read'],
    validateToken: (boundEnv) => (resource, token) =>
      (boundEnv.AUTH as unknown as AuthBinding).validateToken(resource, token),
    handler: { fetch: oauthHandler },
  });
}

/** The handler behind a validated OAuth token: scope first, then the tenant gate. */
async function oauthHandler(request: Request, env: Env, ctx: OAuthResourceContext<OAuthProps>): Promise<Response> {
  if (new URL(request.url).pathname !== '/mcp') return notFound();

  let gate: GateOutcome;
  try {
    gate = await authorizeOAuthRequest(request, env, ctx.auth);
  } catch (failure) {
    return serverError(failure);
  }
  if (!gate.ok) return gate.response;
  if (request.method === 'POST') return dispatchTenantPost(request, env, gate);
  return methodNotAllowed();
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

    // The Connect key routes are a browser surface with their own credential:
    // the opaque session cookie, validated by the authorization Worker over
    // `AUTH`. They are not behind the resource server (no bearer) and not behind
    // `TENANCY_MODE`, so they are answered before either is consulted. They also
    // come before the foreign-Origin check below, because they own a narrower rule:
    // the dashboard origin is answered with CORS and every other origin is refused
    // (see `handleConnect`).
    if (url.pathname.startsWith('/connect/') || url.pathname === '/connect') {
      return handleConnect(request, env);
    }

    // PayPal's donation webhook. Its credential is PayPal's signature,
    // verified by postback in `handleDonationWebhook`, so it sits outside the
    // bearer and tenancy branches like `/connect` does.
    if (url.pathname === '/paypal/webhook') {
      return handleDonationWebhook(request, env);
    }

    // Ko-fi's payment webhook. Its credential is the verification token Ko-fi carries in the
    // body, compared in constant time in `handleKofiWebhook`, so it sits outside the bearer,
    // tenancy and Origin branches too: it is server-to-server and names no tenant.
    if (url.pathname === KOFI_WEBHOOK_ROUTE) {
      return handleKofiWebhook(request, env);
    }

    // The derived Ko-fi redeem code fetched by the n8n stack's Ko-fi workflow. Its credential is the
    // `KOFI_CODE_TOKEN` bearer, compared in constant time in `handleKofiCode`, so it sits beside the
    // webhook outside the bearer, tenancy and Origin branches: server-to-server, names no tenant.
    if (url.pathname === KOFI_CODE_ROUTE) {
      return handleKofiCode(request, env);
    }

    // The claim email's durable state, claimed before Gmail is called and settled after (issue #310).
    // Same `KOFI_CODE_TOKEN` bearer and server-to-server position as `/kofi/code`.
    if (url.pathname === KOFI_EMAIL_CLAIM_ROUTE) {
      return handleKofiEmailClaim(request, env);
    }
    if (url.pathname === KOFI_EMAIL_SENT_ROUTE) {
      return handleKofiEmailSent(request, env);
    }
    if (url.pathname === KOFI_EMAIL_FAILED_ROUTE) {
      return handleKofiEmailFailed(request, env);
    }

    // The deploy's own notice to customers: the landing workflow calls this after
    // publishing the legal pages. Its credential is `POLICY_NOTICE_TOKEN`, a shared
    // secret rather than a customer bearer or a signature, so it sits outside the
    // tenancy branches like `/connect` and `/paypal/webhook` do. It names no tenant
    // and reaches none of the tool surface.
    if (url.pathname === POLICY_NOTICE_ROUTE) {
      return handlePolicyNotice(request, env);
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

    // RFC 9728 discovery belongs to the resource server, including the bare
    // well-known path, which it answers with 404. Nothing here hand-rolls the
    // document or its location.
    if (url.pathname === PROTECTED_RESOURCE_PREFIX || url.pathname.startsWith(`${PROTECTED_RESOURCE_PREFIX}/`)) {
      return resourceServer(env).fetch(request, env, _ctx);
    }

    // A download link is its own credential (an opaque, ten-minute token naming one stored copy), so it is answered
    // before the bearer gate and sets no CORS header: a browser on another origin cannot read it from script.
    if (url.pathname.startsWith(FILE_LINK_ROUTE)) return handleFileLink(request, env);

    // A removal link is its own credential too (an opaque token naming one address and one class of
    // mail), and works without a session: `GET` shows the button, `POST` ends the class. It sits beside
    // the file link, before the bearer gate, sets no CORS header and never names the address (issue #136).
    if (url.pathname.startsWith(UNSUBSCRIBE_PATH)) return handleEmailUnsubscribe(request, env);

    if (url.pathname !== '/mcp') return notFound();

    // Two credentials, two routes. At the canonical resource origin, no bearer
    // or a bearer in the issuer's opaque `user:grant:secret` shape is the
    // resource server's: it publishes the challenge, validates over `AUTH` and
    // dispatches to `oauthHandler`. Everything else — another origin, or a
    // hand-provisioned tenant token (or the operator's shared token) — takes
    // the path below unchanged and never asks `AUTH`.
    const token = presentedToken(request);
    const canonicalOrigin = url.origin === new URL(env.MCP_RESOURCE).origin;
    // A request with no credential belongs to the resource server in every mode:
    // that is where the 401 challenge and the metadata live, and a client cannot
    // discover the issuer without them. A *presented* OAuth bearer belongs there
    // only when tenancy is on, because it is validated into a tenant principal;
    // with `TENANCY_MODE=off` there is no tenant to resolve, so routing it here
    // would reach the tenant gate with no keyring loaded and answer 500.
    const discovery = canonicalOrigin && (token === null || token === '');
    const oauthBearer = canonicalOrigin && mode === 'on' && token !== null && token !== '' && isOAuthToken(token);
    if (discovery || oauthBearer) {
      if (mode === 'off' && !env.MCP_AUTH_TOKEN) {
        // Fail closed and loudly: an unset token must never mean "open to the world".
        return serverError(new Error('MCP_AUTH_TOKEN is not set'));
      }
      return resourceServer(env).fetch(request, env, _ctx);
    }

    if (mode === 'on') {
      let gate: GateOutcome;
      try {
        gate = await authorizeTenantRequest(request, env);
      } catch (failure) {
        return serverError(failure);
      }
      if (!gate.ok) return gate.response;
      if (request.method === 'POST') return dispatchTenantPost(request, env, gate);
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

  /**
   * The Worker's one Cron Trigger (every fifteen minutes, declared in `wrangler.jsonc`), doing the three sweeps that
   * cannot run on a request: cancel the donation invoices that outlived their 24 hours and mark them `cancelled` (#182),
   * drop the file links that have ended (#212), and purge accounts whose 7-day deletion grace period is over (#324).
   * Each is idempotent, runs on the clock rather than on traffic, and a failure is logged and the pass goes on — a
   * cron that threw would keep the next sweep from happening.
   */
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await sweepExpiredInvoices(env);
    try {
      const dropped = await new FileLinksRepository(env.DB).deleteExpired(Date.now());
      if (dropped > 0) console.log(`file link sweep: ${dropped} ended links dropped`);
    } catch (error) {
      console.error('file link sweep: failed, the rows stay for the next pass', error);
    }
    try {
      await purgeDueAccountDeletions(env, Date.now());
    } catch (error) {
      console.error('account deletion sweep: failed, the due accounts stay for the next pass', error);
    }
  },
} satisfies ExportedHandler<Env>;
