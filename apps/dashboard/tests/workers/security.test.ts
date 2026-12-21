import { describe, expect, it, vi } from 'vitest';
import { NO_SCRIPT_CSS } from '~/lib/noScript';
import { LOCAL_ORIGINS, ORIGINS, PRODUCTION_ORIGINS } from '~/lib/origins';
import { contentSecurityPolicy, currentCspNonce, NO_SCRIPT_CSS_HASH, withSecurityHeaders } from '~/lib/security';
import assetHeadersSource from '../../public/_headers?raw';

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

const SITE = 'https://dash.eisora.syn-forge.com';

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
  const answered = await worker.fetch(new Request(`${SITE}/`));
  return answered;
}

const DOCUMENT = new Response('<!doctype html><html lang="en"><body></body></html>', {
  headers: { 'content-type': 'text/html; charset=utf-8' },
});
const NOT_FOUND = new Response('no such page', { status: 404, headers: { 'content-type': 'text/plain' } });
const FAILURE = Response.json({ error: 'Internal Server Error' }, { status: 500 });

describe('the security headers on a Worker response', () => {
  it('sets every header on the document and on responses that are not the document', async () => {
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
      expect(directive.get('img-src')).toBe("'self' data:");
      expect(directive.get('form-action')).toBe("'none'");
      expect(directive.get('base-uri')).toBe("'none'");
      expect(directive.get('object-src')).toBe("'none'");
      expect(directive.get('frame-ancestors')).toBe("'none'");

      // The nonce in the header is the one the router saw while it stamped the inline hydration scripts.
      const nonce = /'nonce-([0-9a-f]{32})'/.exec(directive.get('script-src') ?? '')?.[1];
      expect(nonce, `nonce in ${String(csp)}`).toBeDefined();
      expect(headers.get('x-render-nonce')).toBe(nonce);
      expect(directive.get('script-src')).toBe(`'self' 'nonce-${String(nonce)}'`);
    }
  });

  it('puts the nonce only where the policy expects it: the header of each response', async () => {
    const [first, second] = await Promise.all([respondAs(DOCUMENT.clone()), respondAs(NOT_FOUND.clone())]);
    const nonceOf = (answered: Response) =>
      /'nonce-([0-9a-f]{32})'/.exec(answered.headers.get('content-security-policy') ?? '')?.[1];
    expect(nonceOf(first)).not.toBe(nonceOf(second));
    expect(first.headers.get('x-render-nonce')).toBe(nonceOf(first));
    expect(second.headers.get('x-render-nonce')).toBe(nonceOf(second));
  });

  it('still sends every header when the handler throws, synchronously or not, with a nonce of the same shape', async () => {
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
      const csp = directives(answered.headers.get('content-security-policy') ?? '');
      expect(csp.get('script-src')).toMatch(/^'self' 'nonce-[0-9a-f]{32}'$/);
    }
  });

  it('names exactly the two API origins in connect-src, with no wildcard anywhere', async () => {
    const answered = await respondAs(DOCUMENT.clone());
    const csp = answered.headers.get('content-security-policy') ?? '';
    const connect = directives(csp).get('connect-src') ?? '';

    expect(connect).toBe(`${ORIGINS.auth} ${ORIGINS.mcp}`);
    expect(connect.split(' ')).toEqual([ORIGINS.auth, ORIGINS.mcp]);
    expect(csp).not.toContain('*');

    // The production policy, the one a build serves, names the production hosts and nothing else.
    const production = contentSecurityPolicy(PRODUCTION_ORIGINS);
    expect(directives(production).get('connect-src')).toBe(`${PRODUCTION_ORIGINS.auth} ${PRODUCTION_ORIGINS.mcp}`);
    const hosts = production.split(/[ ;]+/).filter((token) => /^[a-z][a-z0-9+.-]*:\/\//i.test(token));
    expect(hosts).toEqual([PRODUCTION_ORIGINS.auth, PRODUCTION_ORIGINS.mcp]);
    expect(production).not.toContain('*');
  });

  it('allows no inline script and no eval', async () => {
    const csp = (await respondAs(DOCUMENT.clone())).headers.get('content-security-policy') ?? '';
    const scripts = directives(csp).get('script-src') ?? '';

    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain('unsafe-hashes');
    expect(scripts).toMatch(/^'self' 'nonce-[0-9a-f]{32}'$/);
  });

  it('allows the one inline style by its hash, not by opening style-src', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(NO_SCRIPT_CSS));
    const hash = `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
    expect(NO_SCRIPT_CSS_HASH).toBe(hash);

    const csp = (await respondAs(DOCUMENT.clone())).headers.get('content-security-policy') ?? '';
    expect(directives(csp).get('style-src')).toBe(`'self' '${hash}'`);
  });

  it('under vite dev names the two local Workers and no production host', () => {
    expect(import.meta.env.DEV).toBe(true);

    const csp = contentSecurityPolicy(ORIGINS);
    expect(directives(csp).get('connect-src')).toBe(`${LOCAL_ORIGINS.auth} ${LOCAL_ORIGINS.mcp}`);
    expect(csp).not.toContain(PRODUCTION_ORIGINS.auth);
    expect(csp).not.toContain(PRODUCTION_ORIGINS.mcp);
  });
});

/**
 * The assets layer serves `public/` and the built bundle before the Worker, so `src/lib/security.ts` never runs
 * for them (issue #225). `public/_headers` is the file that layer reads; `_headers` syntax has no named
 * placeholders in Workers assets, only a path or a trailing `*`, so this parses that subset.
 */
interface HeaderRule {
  readonly pattern: string;
  readonly headers: (readonly [string, string])[];
}

function headerRules(source: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | undefined;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = { pattern: trimmed, headers: [] };
      rules.push(current);
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon === -1 || current === undefined) throw new Error(`malformed _headers line: ${line}`);
    current.headers.push([trimmed.slice(0, colon).trim().toLowerCase(), trimmed.slice(colon + 1).trim()]);
  }
  return rules;
}

function matchesAsset(pattern: string, path: string): boolean {
  return pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path;
}

/** The headers the assets layer would apply to `path`: matching blocks in order, later values winning. */
function headersForAsset(path: string): Map<string, string> {
  const applied = new Map<string, string>();
  for (const rule of headerRules(assetHeadersSource)) {
    if (!matchesAsset(rule.pattern, path)) continue;
    for (const [name, value] of rule.headers) applied.set(name, value);
  }
  return applied;
}

const ASSET_PATHS = ['/assets/index-abc123.js', '/assets/app-abc123.css', '/fonts/libre-caslon-text-400-latin.woff2'];

const ASSET_HEADER_NAMES = [
  'x-content-type-options',
  'referrer-policy',
  'strict-transport-security',
  'x-frame-options',
];

const builtAssetHeaders = import.meta.glob<string>('/dist/client/*', {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('the security headers on static assets (issue #225)', () => {
  it('gives every asset path the same four headers the Worker sets, by exact value', () => {
    for (const path of ASSET_PATHS) {
      const headers = headersForAsset(path);
      expect(headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(headers.get('referrer-policy'), path).toBe('no-referrer');
      expect(headers.get('strict-transport-security'), path).toBe('max-age=31536000; includeSubDomains');
      expect(headers.get('x-frame-options'), path).toBe('DENY');
    }
  });

  it('keeps the asset values equal to the ones withSecurityHeaders sets, so the two cannot drift', () => {
    const workerHeaders = withSecurityHeaders(new Response('asset'), ORIGINS).headers;
    for (const path of ASSET_PATHS) {
      const headers = headersForAsset(path);
      for (const name of ASSET_HEADER_NAMES) {
        expect(headers.get(name), `${name} on ${path}`).toBe(workerHeaders.get(name));
      }
    }
  });

  it('does not restate the document CSP on assets, and sets no detached or unknown security header', () => {
    for (const path of ASSET_PATHS) {
      const headers = headersForAsset(path);
      expect(headers.has('content-security-policy'), path).toBe(false);
      expect([...headers.keys()].sort()).toEqual([...ASSET_HEADER_NAMES].sort());
    }
    for (const rule of headerRules(assetHeadersSource)) {
      for (const [name] of rule.headers) {
        expect(name).not.toBe('content-security-policy');
      }
    }
  });

  it('ships the file unchanged in the built client directory, so the assets layer receives it', () => {
    // CI's `bun run check` does not build, so dist/ exists only in a checkout that ran the dashboard build. When
    // it does, the copy in dist/client/ must be byte-identical to public/_headers.
    const copies = Object.entries(builtAssetHeaders)
      .filter(([path]) => path.endsWith('/_headers'))
      .map(([, source]) => source);
    expect(copies).toEqual(copies.map(() => assetHeadersSource));
  });
});
