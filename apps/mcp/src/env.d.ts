/**
 * Secret bindings. `wrangler types` covers the plain vars, but secrets are only
 * emitted when the schema knows about them, so they are declared here to keep
 * typecheck independent of generation order.
 *
 * This file is a script, not a module: ambient `declare module` blocks only
 * work there. `interface Env` merges with the generated declaration.
 */

/** Vite's `?raw` import of the D1 migration, used by tests in workerd (no fs there). */
declare module '*.sql?raw' {
  const value: string;
  export default value;
}

interface Env {
  ZOTERO_API_KEY: string;
  MCP_AUTH_TOKEN: string;
  /** The page renderer's `X-Render-Token`. Set with `wrangler secret put RENDER_TOKEN`. */
  RENDER_TOKEN: string;
}
