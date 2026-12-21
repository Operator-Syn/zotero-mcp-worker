import { describe, expect, it, vi } from 'vitest';
import { NO_SCRIPT_CSS } from '~/lib/noScript';
import { contentSecurityPolicy, currentCspNonce, NO_SCRIPT_CSS_HASH } from '~/lib/security';

/**
 * The response the Worker serves, driven through its real entry (`src/server.ts`) with only Start's renderer replaced.
 * The renderer is the one thing that cannot run here — it needs the plugin's virtual modules — so it is stubbed, and
 * `server.ts` keeps the nonce scope, the headers and the path every response actually takes.
 */

const { startFetch } = vi.hoisted(() => ({
  startFetch: vi.fn<(request: Request) => Response | Promise<Response>>(),
}));

vi.mock('@tanstack/react-start/server-entry', () => ({
  default: { fetch: startFetch },
  createServerEntry: (entry: unknown) => entry,
}));

import worker from '~/server';

const SITE = 'https://eisora.syn-forge.com';

/** The policy as a directive → value map, so each one is asserted alone rather than as a substring. */
function directives(csp: string): Map<string, string> {
  return new Map(
    csp.split('; ').map((directive) => {
      const [name, ...value] = directive.split(' ');
      return [name ?? '', value.join(' ')];
    }),
  );
}

/** The renderer's answer, carrying what the render saw of the nonce, so the header and the router can be compared. */
function rendererAnswers(response: Response): void {
  startFetch.mockImplementationOnce(() => {
    const headers = new Headers(response.headers);
    headers.set('x-render-nonce', currentCspNonce() ?? 'none');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  });
}

async function respondAs(response: Response): Promise<Response> {
  rendererAnswers(response);
  return worker.fetch(new Request(`${SITE}/`));
}

const DOCUMENT = new Response('<!doctype html><html lang="en"><body></body></html>', {
  headers: { 'content-type': 'text/html; charset=utf-8' },
});
const NOT_FOUND = new Response('no such page', { status: 404, headers: { 'content-type': 'text/plain' } });
const FAILURE = Response.json({ error: 'Internal Server Error' }, { status: 500 });

describe('the security headers on a landing Worker response', () => {
  it('sets every header on the document, a 404 and a 500', async () => {
    for (const response of [DOCUMENT, NOT_FOUND, FAILURE]) {
      const answered = await respondAs(response.clone());
      const headers = answered.headers;
      expect(answered.status, `status ${response.status}`).toBe(response.status);

      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('referrer-policy')).toBe('no-referrer');
      expect(headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(headers.get('x-frame-options')).toBe('DENY');

      const csp = headers.get('content-security-policy');
      expect(csp, `content-security-policy on ${response.status}`).not.toBeNull();
      const directive = directives(csp ?? '');
      expect([...directive.keys()]).toEqual([
        'default-src',
        'script-src',
        'style-src',
        'style-src-elem',
        'font-src',
        'img-src',
        'connect-src',
        'form-action',
        'base-uri',
        'object-src',
        'frame-ancestors',
      ]);
      expect(directive.get('default-src')).toBe("'self'");
      expect(directive.get('font-src')).toBe("'self'");
      // The favicon in `src/routes/__root.tsx` is a `data:` URL, and so are the CSS grain textures.
      expect(directive.get('img-src')).toBe("'self' data:");
      expect(directive.get('form-action')).toBe("'none'");
      expect(directive.get('base-uri')).toBe("'none'");
      expect(directive.get('object-src')).toBe("'none'");
      expect(directive.get('frame-ancestors')).toBe("'none'");

      // The nonce in the header is the one the router saw while it stamped the inline hydration scripts.
      const nonce = /'nonce-([0-9a-f]{32})'/.exec(directive.get('script-src') ?? '')?.[1];
      expect(nonce, `nonce in ${String(csp)}`).toBeDefined();
      expect(headers.get('x-render-nonce')).toBe(nonce);
    }
  });

  it('puts a fresh nonce on each response and never reuses one', async () => {
    const [first, second] = await Promise.all([respondAs(DOCUMENT.clone()), respondAs(NOT_FOUND.clone())]);
    const nonceOf = (answered: Response) =>
      /'nonce-([0-9a-f]{32})'/.exec(answered.headers.get('content-security-policy') ?? '')?.[1];
    expect(nonceOf(first)).toBeDefined();
    expect(nonceOf(first)).not.toBe(nonceOf(second));
    expect(first.headers.get('x-render-nonce')).toBe(nonceOf(first));
    expect(second.headers.get('x-render-nonce')).toBe(nonceOf(second));
  });

  it('still sends every header when the handler throws, synchronously or not', async () => {
    const throwing = [
      () => {
        throw new Error('render crashed');
      },
      () => Promise.reject(new Error('stream setup failed')),
    ];
    for (const fails of throwing) {
      startFetch.mockImplementationOnce(fails);
      const answered = await worker.fetch(new Request(`${SITE}/`));
      expect(answered.status).toBe(500);
      expect(answered.headers.get('x-content-type-options')).toBe('nosniff');
      expect(answered.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(answered.headers.get('x-frame-options')).toBe('DENY');
      const csp = directives(answered.headers.get('content-security-policy') ?? '');
      expect(csp.get('frame-ancestors')).toBe("'none'");
      expect(csp.get('script-src')).toMatch(/^'self' 'nonce-[0-9a-f]{32}' https:\/\/static\.cloudflareinsights\.com$/);
    }
  });

  it('allows no inline script, no eval and no wildcard', async () => {
    const csp = (await respondAs(DOCUMENT.clone())).headers.get('content-security-policy') ?? '';
    const scripts = directives(csp).get('script-src') ?? '';

    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain('*');
    expect(scripts).toMatch(/^'self' 'nonce-[0-9a-f]{32}' /);
  });

  /**
   * The privacy page says Cloudflare Web Analytics measures the site. Cloudflare's own CSP guidance names the two
   * hosts: the script it injects, and the endpoint the beacon posts to. A policy that omits either breaks a
   * behaviour the page states it has.
   * https://developers.cloudflare.com/web-analytics/faq/#what-do-i-need-to-add-to-my-content-security-policy-csp
   */
  it('allows the Cloudflare Web Analytics beacon the privacy page promises', async () => {
    const csp = (await respondAs(DOCUMENT.clone())).headers.get('content-security-policy') ?? '';
    const directive = directives(csp);

    expect(directive.get('script-src')).toContain('https://static.cloudflareinsights.com');
    // `'self'` is the automatic-injection endpoint (`/cdn-cgi/rum` on this origin); the second host is the manual
    // embed's, so switching setup does not need a policy change.
    expect(directive.get('connect-src')).toBe("'self' https://cloudflareinsights.com");
  });

  /**
   * The page sets its custom properties through `[--prop:value]` classes, so no style attribute is needed and the
   * policy carries no `unsafe-inline` in any directive. The legacy `style-src` names the same hash as
   * `style-src-elem`, so a browser without the split directives keeps the noscript rule and loses nothing else.
   */
  it('allows no unsafe-inline anywhere and pins inline style elements by hash', async () => {
    const csp = (await respondAs(DOCUMENT.clone())).headers.get('content-security-policy') ?? '';
    const directive = directives(csp);

    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(directive.get('style-src-elem')).toBe(`'self' '${NO_SCRIPT_CSS_HASH}'`);
    expect(directive.get('style-src')).toBe(directive.get('style-src-elem'));
    expect(directive.has('style-src-attr')).toBe(false);
    expect(contentSecurityPolicy()).not.toContain('unsafe-inline');
  });

  it('recomputes the noscript stylesheet hash from source, so the two cannot drift', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(NO_SCRIPT_CSS));
    const hash = `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
    expect(NO_SCRIPT_CSS_HASH).toBe(hash);
  });

  it('names only the two analytics values outside this origin, and no production Dashboard host', () => {
    // The render path without a nonce (a client-side render) keeps the same policy minus the nonce.
    const client = contentSecurityPolicy();
    expect(directives(client).get('script-src')).toBe("'self' https://static.cloudflareinsights.com");
    const hosts = client.split(/[ ;]+/).filter((token) => /^[a-z][a-z0-9+.-]*:\/\//i.test(token));
    expect(hosts).toEqual(['https://static.cloudflareinsights.com', 'https://cloudflareinsights.com']);
  });
});
