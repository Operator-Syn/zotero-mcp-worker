import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/**
 * Tests run inside the real Workers runtime with the same bindings as
 * `wrangler dev`: the provider's KV namespace, the D1 database the accounts
 * migration targets, and the issuer the discovery document advertises.
 *
 * Google is never called: each test stubs `fetch` with `vi.stubGlobal`, so the
 * client id and secret here are placeholders, not credentials.
 *
 * The compatibility date is pinned below the production config because the
 * plugin bundles its own workerd, which lags wrangler's.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        compatibilityDate: '2026-08-22',
        bindings: {
          ISSUER: 'https://auth.syn-forge.com',
          GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
          GOOGLE_CLIENT_SECRET: 'test-client-secret',
          // Placeholders, like the Google pair: Mailjet is never called, each test stubs `fetch`.
          MAILJET_API_KEY: 'test-mailjet-key',
          MAILJET_SECRET_KEY: 'test-mailjet-secret',
        },
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
