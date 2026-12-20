/**
 * The three origins this page knows about. They are constants, not Worker vars: the dashboard binds nothing and
 * declares no vars, and an origin is not a secret. The Workers' own allow-list (`@zmcp/core`'s dashboard.ts) names the
 * same dashboard origins, and `tests/jsdom/origins.test.ts` holds the two lists together.
 */
export interface Origins {
  /** `apps/auth`: Google sign-in, which the page navigates to. */
  readonly auth: string;
  /** `apps/mcp`: the four Connect JSON routes, which the page fetches. */
  readonly mcp: string;
  /** This page, as the Workers know it: the `return` URL after sign-in. */
  readonly dashboard: string;
}

export const PRODUCTION_ORIGINS: Origins = {
  auth: 'https://auth.syn-forge.com',
  mcp: 'https://zotero-mcp.syn-forge.com',
  dashboard: 'https://dash.eisora.syn-forge.com',
};

/** `bun run --cwd apps/auth dev` (8788), `bun run dev` (8787) and this app's dev server (3101). */
export const LOCAL_ORIGINS: Origins = {
  auth: 'http://127.0.0.1:8788',
  mcp: 'http://127.0.0.1:8787',
  dashboard: 'http://127.0.0.1:3101',
};

/** `vite dev` talks to the local Workers; every build talks to production. */
export const ORIGINS: Origins = import.meta.env.DEV ? LOCAL_ORIGINS : PRODUCTION_ORIGINS;

/**
 * The address a person gives an assistant: the MCP resource, which is the MCP Worker's origin plus `/mcp`.
 * `tests/jsdom/origins.test.ts` holds it equal to `MCP_RESOURCE` in `apps/mcp/wrangler.jsonc`, the value the Worker
 * itself advertises as its resource.
 */
export function mcpEndpoint(origins: Origins): string {
  return new URL('/mcp', origins.mcp).toString();
}

/** Where "Sign in with Google" goes: the authorization Worker, told to send the person back here afterwards. */
export function signInUrl(origins: Origins): string {
  const url = new URL('/connect/signin', origins.auth);
  url.searchParams.set('return', `${origins.dashboard}/`);
  return url.toString();
}
