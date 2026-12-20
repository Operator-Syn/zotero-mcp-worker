import { cloudflareTest } from '@cloudflare/vitest-plugin';
import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Two projects, because the page has two kinds of code.
 *
 * `workers` runs in workerd, the runtime the dashboard deploys to: the API client's `fetch`, `Headers` and `Response`
 * handling is real there, and so is the page's server render. `jsdom` runs the page itself in a DOM: typing, submitting
 * and clicking need one, and workerd has none. Static checks of the repository's files (the theme against the landing
 * page, the Worker config) also sit under `jsdom`, which is plain node with a DOM added, so `node:fs` works there.
 *
 * Neither project binds anything, because the dashboard binds nothing. The compatibility date is pinned below the
 * production config because the plugin bundles its own workerd, which lags wrangler's.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    projects: [
      {
        extends: true,
        plugins: [cloudflareTest({ miniflare: { compatibilityDate: '2026-08-22' } })],
        test: { name: 'workers', include: ['tests/workers/**/*.test.{ts,tsx}'] },
      },
      {
        extends: true,
        plugins: [viteReact()],
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          // A real origin: jsdom has no localStorage on an opaque one, and the tests assert on the storage calls.
          environmentOptions: { jsdom: { url: 'http://127.0.0.1:3101/' } },
          // Node 25+ ships its own localStorage, which answers undefined without a backing file and shadows jsdom's.
          execArgv: ['--no-experimental-webstorage'],
          include: ['tests/jsdom/**/*.test.{ts,tsx}'],
        },
      },
    ],
  },
});
