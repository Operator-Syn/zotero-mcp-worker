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
        },
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
