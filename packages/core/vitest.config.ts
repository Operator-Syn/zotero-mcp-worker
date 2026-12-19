import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/**
 * Core's own suite, in core's own directory.
 *
 * It needs the Workers runtime for two reasons the plain Node pool cannot serve:
 * AES-GCM goes through WebCrypto, and `tenants.ts` is exercised against a real
 * D1 database. The binding is declared here rather than inherited from an app,
 * because this package owns `migrations/` — it owns the schema its tests run
 * against, and an app's config is not the place to say so.
 *
 * The compatibility date is pinned for the same reason as the app's: the plugin
 * bundles its own workerd, which lags wrangler's, and tests may only use a date
 * that runtime supports.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: '2026-08-22',
        d1Databases: ['DB'],
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
