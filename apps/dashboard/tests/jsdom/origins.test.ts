import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LOCAL_ORIGINS, mcpEndpoint, PRODUCTION_ORIGINS, signInUrl } from '~/lib/origins';
import { dashboardOrigins } from '../../../../packages/core/src/dashboard';

/** The MCP Worker's config as text, read once at import like the other jsdom tests read their files. */
// A path from the module's own location, as a string: the jsdom `URL` class is not the one `fileURLToPath` wants.
const MCP_WRANGLER = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../mcp/wrangler.jsonc'),
  'utf8',
);

/**
 * The page's idea of where it lives, held to the Workers' idea of which dashboard they trust. The Workers answer CORS
 * and follow a `return` URL only for the origins in `@zmcp/core`'s allow-list; a page on any other origin would sign
 * in and then be refused by both.
 */

describe('the origins', () => {
  it('put this page on the origin each Worker trusts for the same deployment', () => {
    expect(dashboardOrigins(PRODUCTION_ORIGINS.auth)).toEqual([PRODUCTION_ORIGINS.dashboard]);
    expect(dashboardOrigins(PRODUCTION_ORIGINS.mcp)).toEqual([PRODUCTION_ORIGINS.dashboard]);
    expect(dashboardOrigins(LOCAL_ORIGINS.auth)).toEqual([LOCAL_ORIGINS.dashboard]);
  });

  it('send sign-in to the authorization Worker, with this page as the place to come back to', () => {
    const production = new URL(signInUrl(PRODUCTION_ORIGINS));
    expect(production.origin + production.pathname).toBe('https://auth.syn-forge.com/connect/signin');
    expect(production.searchParams.get('return')).toBe('https://dash.eisora.syn-forge.com/');

    const local = new URL(signInUrl(LOCAL_ORIGINS));
    expect(local.origin).toBe('http://127.0.0.1:8788');
    expect(local.searchParams.get('return')).toBe('http://127.0.0.1:3101/');
  });

  it('give an assistant the address the MCP Worker itself advertises as its resource', () => {
    const resource = MCP_WRANGLER.match(/"MCP_RESOURCE":\s*"([^"]+)"/)?.[1];
    expect(resource).toBeDefined();
    expect(mcpEndpoint(PRODUCTION_ORIGINS)).toBe(resource);
    expect(mcpEndpoint(LOCAL_ORIGINS)).toBe('http://127.0.0.1:8787/mcp');
  });

  it('are bare origins: no path, no trailing slash, so they compare as the Workers compare', () => {
    for (const origin of [...Object.values(PRODUCTION_ORIGINS), ...Object.values(LOCAL_ORIGINS)]) {
      expect(new URL(origin).origin).toBe(origin);
    }
  });
});
