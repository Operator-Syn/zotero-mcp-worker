/**
 * The headers every response from the dashboard Worker carries, and the per-request nonce the page's own inline
 * scripts need. This module is imported by the router as well as the Worker entry, so it holds no Node API: the nonce
 * scope is registered by `src/server.ts`, which is the only server-only file in the chain, and read here through a
 * `Symbol.for` global. That is the same shape `@tanstack/start-storage-context` uses, and it keeps the browser bundle
 * free of `node:async_hooks`.
 *
 * Why the policy: the page takes a Zotero API key in a password field and posts it to the MCP Worker. Without a CSP,
 * any script injected on this origin reads the field (or the session) and posts it anywhere. `connect-src` is the one
 * directive that must stay exact: it names the two origins in `origins.ts` and nothing else, so an injected script has
 * nowhere to send the key even if it runs.
 */
import type { Origins } from '~/lib/origins';

/**
 * SHA-256 of `NO_SCRIPT_CSS`, the root document's only inline style. With script off the `<noscript>` rule must still
 * apply, and `style-src 'self'` alone would block it; a hash allows that one rule without `'unsafe-inline'`.
 * `tests/workers/security.test.ts` recomputes the digest from `NO_SCRIPT_CSS` and fails if the two drift.
 */
export const NO_SCRIPT_CSS_HASH = 'sha256-3UpZLcmesJxJIytSG3AcuU3kW9VU+UREXoMJEPb/nZU=';

/** The per-request nonce channel. `run` opens the scope, `get` reads it inside the same async call chain. */
export interface NonceScope {
  readonly run: <T>(nonce: string, fn: () => T) => T;
  readonly get: () => string | undefined;
}

const SCOPE_KEY = Symbol.for('eisora:csp-nonce');

function isNonceScope(value: unknown): value is NonceScope {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function';
}

/** Called once by the Worker entry, server-side only. The browser build never registers a scope. */
export function registerNonceScope(scope: NonceScope): void {
  (globalThis as unknown as Record<symbol, unknown>)[SCOPE_KEY] = scope;
}

/** The nonce for the response being rendered, or `undefined` in the browser. */
export function currentCspNonce(): string | undefined {
  const scope = (globalThis as unknown as Record<symbol, unknown>)[SCOPE_KEY];
  return isNonceScope(scope) ? scope.get() : undefined;
}

/** `connect-src` is derived, never retyped: a second copy of the hosts is a policy that disagrees with the code. */
export function connectSources(origins: Origins): string {
  return `${origins.auth} ${origins.mcp}`;
}

/** The full policy, one directive per line of this array, in the order the response carries them. */
export function contentSecurityPolicy(origins: Origins, nonce?: string): string {
  const scripts = nonce === undefined ? "'self'" : `'self' 'nonce-${nonce}'`;
  return [
    "default-src 'self'",
    `script-src ${scripts}`,
    `style-src 'self' '${NO_SCRIPT_CSS_HASH}'`,
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src ${connectSources(origins)}`,
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * A copy of `response` with the security headers set. It copies the body stream rather than buffering it, so the
 * document keeps streaming, and it runs for every response the Worker produces: the document, a route's own response,
 * a 404, and the error response Start builds.
 */
export function withSecurityHeaders(response: Response, origins: Origins, nonce?: string): Response {
  const headers = new Headers(response.headers);
  headers.set('content-security-policy', contentSecurityPolicy(origins, nonce));
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  // The name is HTTPS-only. The nested dashboard host still gets this: nginx on the VPS terminates TLS for it and
  // proxies to the Worker, so the header reaches the browser through that hop.
  headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  // `frame-ancestors 'none'` is the rule modern browsers apply; this is for the ones that only know the old header.
  headers.set('x-frame-options', 'DENY');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
