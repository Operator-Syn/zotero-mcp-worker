import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/**
 * The core's own suite, in the Workers runtime so the tools run against a real R2 bucket and WebCrypto.
 *
 * The bindings are the values the Worker deploys with, declared here because the core owns its tests and an app's
 * config is not the place to say what they need. `PDF_BUCKET` is a local miniflare bucket; the renderer and
 * Zotero are stubbed at `fetch`, so nothing here reaches a network. The compatibility date is pinned for the same
 * reason as every other config: the plugin bundles its own workerd, which lags wrangler's.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: '2026-08-22',
        r2Buckets: ['PDF_BUCKET'],
        bindings: {
          ZOTERO_API_KEY: 'test-zotero-key',
          ZOTERO_LIBRARY_TYPE: 'group',
          ZOTERO_LIBRARY_ID: '6767052',
          ZOTERO_USER_ID: '',
          DEFAULT_STYLE: 'apa',
          ZOTERO_WRITE_ENABLED: 'true',
          ZOTERO_MAX_CONCURRENCY: '6',
          RENDER_URL: 'https://pdf-render.example',
          RENDER_TOKEN: 'test-render-token',
        },
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
