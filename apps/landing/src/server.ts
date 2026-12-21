/**
 * The landing Worker's entry, and the only place the per-request nonce exists.
 *
 * Start's own entry is wrapped rather than replaced: the document it renders contains inline hydration scripts, so
 * `script-src 'self'` needs a nonce, and the router stamps that nonce only when it was given one at creation
 * (`router.options.ssr.nonce`) — Start reads that option when it attaches the router's SSR state, before any handler
 * runs. The nonce therefore has to exist before `getRouter()` runs, be visible to it, and reach the response header
 * afterwards. `AsyncLocalStorage` is that channel: request-scoped, so two requests rendering at once cannot trade
 * nonces. `src/router.tsx` reads it through `security.ts`, which is safe to import from the browser.
 *
 * Every response passes through `withSecurityHeaders`, including a route's own response, a 404 and an error.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import handler, { createServerEntry } from '@tanstack/react-start/server-entry';
import { registerNonceScope, withSecurityHeaders } from '~/lib/security';

const nonces = new AsyncLocalStorage<string>();

registerNonceScope({ run: (nonce, fn) => nonces.run(nonce, fn), get: () => nonces.getStore() });

export default createServerEntry({
  async fetch(request, opts) {
    // 122 random bits, hex: a valid CSP base64-value, fresh for every response.
    const nonce = crypto.randomUUID().replaceAll('-', '');
    try {
      const response = await nonces.run(nonce, () => handler.fetch(request, opts));
      return withSecurityHeaders(response, nonce);
    } catch {
      // A handler that throws would otherwise leave the runtime's bare 500, which carries none of the headers.
      return withSecurityHeaders(new Response('Internal error', { status: 500 }), nonce);
    }
  },
});
