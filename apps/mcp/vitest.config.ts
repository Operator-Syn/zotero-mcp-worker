import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/**
 * Tests run inside the real Workers runtime (workerd) with the same bindings as
 * `wrangler dev`, so a passing suite means the actual Worker answered — not a
 * Node re-implementation of it.
 *
 * The plugin is `@cloudflare/vitest-plugin` (formerly @cloudflare/vitest-pool-workers);
 * it exports `cloudflareTest` as a Vite plugin, not `defineWorkersConfig`.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // The plugin bundles its own workerd, which lags wrangler's. Tests may
        // only use a compat date that runtime supports; production keeps today's.
        compatibilityDate: '2026-08-22',
        bindings: {
          ZOTERO_API_KEY: 'test-zotero-key',
          // The auth token is bound here for the same reason as the key above: the
          // suite must pass on a fresh clone, and `.dev.vars` is gitignored. Without
          // this, every authenticated test fails wherever that file is absent.
          MCP_AUTH_TOKEN: 'test-mcp-token',
          // The tenant gate's two bindings. TENANCY_MODE is "off" by default so
          // the existing suite exercises today's deployment; the gate tests
          // override it to "on". The keyring is a valid one-version keyring
          // (base64 of bytes 1..32) so a test that forgets to override it fails
          // on behaviour, not on a missing secret.
          TENANCY_MODE: 'off',
          ZOTERO_KEYRING: '{"1":"AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="}',
          // The renderer is a separate HTTP service; both its URL and secret are
          // bound here so a test never depends on (or calls) the deployed one.
          RENDER_URL: 'https://pdf-render.example',
          RENDER_TOKEN: 'test-render-token',
          // PayPal verification. The API base is deliberately not paypal.com:
          // a test that forgets its fetch stub fails on DNS instead of reaching
          // the real service.
          PAYPAL_API_BASE: 'https://api-m.paypal.test',
          PAYPAL_CLIENT_ID: 'test-paypal-client',
          PAYPAL_CLIENT_SECRET: 'test-paypal-secret',
          PAYPAL_WEBHOOK_ID: 'WH-TEST-0001',
        },
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
