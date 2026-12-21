/**
 * The headers every landing response carries, and the per-request nonce the page's own inline scripts need.
 *
 * Why the policy: the page renders on a Worker and its document carries Start's inline hydration scripts, so
 * `script-src 'self'` alone would block them and leave the page inert. They cannot be hashed (the serialised match
 * data changes per request), so they need a nonce, and the nonce has to exist before the render starts. The scope
 * below is registered by `src/server.ts` — the only server-only file in the chain — and read back through a
 * `Symbol.for` global, so this module stays free of `node:async_hooks` and safe to import from the browser.
 *
 * The page takes no input and posts nothing, so `connect-src` names only what it actually talks to: this origin, and
 * Cloudflare's analytics beacon endpoint (the privacy policy states Web Analytics runs). `frame-ancestors 'none'` is
 * why the header set also carries `x-frame-options`: the page holds the sign-in link and must not be framed.
 */

/**
 * SHA-256 of `NO_SCRIPT_CSS`, the root document's only inline style. With script off the `<noscript>` rule must still
 * apply, and `style-src 'self'` alone would block it; a hash allows that one rule without `'unsafe-inline'`.
 * `tests/security.test.ts` recomputes the digest from `NO_SCRIPT_CSS` and fails if the two drift.
 */
export const NO_SCRIPT_CSS_HASH = 'sha256-+PdRT2k/suLSpHiU9CiLLC2aaUpzytpxsZMco/K5nwo=';

/**
 * The analytics beacon, per Cloudflare's Web Analytics CSP guidance: the script is served from one host and the
 * measurements are posted to another. The zone is proxied and Cloudflare injects the beacon itself, which posts to
 * this origin's own `/cdn-cgi/rum`; the second host covers the manual-embed form of the same beacon, so enabling or
 * disabling automatic setup does not need a policy change.
 * https://developers.cloudflare.com/web-analytics/faq/#what-do-i-need-to-add-to-my-content-security-policy-csp
 */
const ANALYTICS_SCRIPT = 'https://static.cloudflareinsights.com';
const ANALYTICS_BEACON = 'https://cloudflareinsights.com';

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

/** The nonce for the response being rendered, or `undefined` outside a request. */
export function currentCspNonce(): string | undefined {
  const scope = (globalThis as unknown as Record<symbol, unknown>)[SCOPE_KEY];
  return isNonceScope(scope) ? scope.get() : undefined;
}

/** The full policy, one directive per line of this array, in the order the response carries them. */
export function contentSecurityPolicy(nonce?: string): string {
  const scripts = nonce === undefined ? "'self'" : `'self' 'nonce-${nonce}'`;
  return [
    "default-src 'self'",
    `script-src ${scripts} ${ANALYTICS_SCRIPT}`,
    // The page is styled by CSS custom properties set on individual elements (`--tilt`, `--reveal-delay`,
    // `--draw-delay` and the legal pages' offset), and CSP has no nonce for a style *attribute*: a hash-only
    // `style-src` would block all of them and flatten the design. `style-src-elem`/`-attr` split the two cases —
    // elements stay hash-pinned below, attributes are allowed — and this line is the fallback for browsers that
    // predate those two directives, which would otherwise lose every inline style at once.
    "style-src 'self' 'unsafe-inline'",
    `style-src-elem 'self' '${NO_SCRIPT_CSS_HASH}'`,
    "style-src-attr 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self' ${ANALYTICS_BEACON}`,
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
export function withSecurityHeaders(response: Response, nonce?: string): Response {
  const headers = new Headers(response.headers);
  headers.set('content-security-policy', contentSecurityPolicy(nonce));
  headers.set('x-content-type-options', 'nosniff');
  // `no-referrer` also means the analytics beacon sends no `Referer`. Cloudflare tolerates that: it reads `Origin`,
  // which no browser will strip, and it says so in the FAQ linked above.
  headers.set('referrer-policy', 'no-referrer');
  // The name is HTTPS-only, and the Worker is reached over the custom domain's TLS; the header is ignored on plain
  // HTTP, so a local `vite dev` run is unaffected.
  headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  // `frame-ancestors 'none'` is the rule modern browsers apply; this is for the ones that only know the old header.
  headers.set('x-frame-options', 'DENY');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
