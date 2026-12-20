import { describe, expect, it } from 'vitest';
import wrangler from '../wrangler.jsonc?raw';

/**
 * What the production deployment is configured to be. Tests drive the handler with an env they build, so none of
 * them would notice `wrangler.jsonc` quietly going back to the single-tenant mode or the retired operator token
 * becoming a required secret again (issue #59). The file is read as text, and only the two values that matter are
 * pulled out of it.
 */
describe('production deployment configuration', () => {
  it('runs on tenancy, so an OAuth token resolves to the customer who stored a key', () => {
    const match = wrangler.match(/^\s*"TENANCY_MODE":\s*"([^"]*)"/m);

    expect(match, 'wrangler.jsonc names TENANCY_MODE').not.toBeNull();
    expect(match?.[1]).toBe('on');
  });

  it('no longer requires the shared operator token as a secret', () => {
    const match = wrangler.match(/"required":\s*\[([^\]]*)\]/);

    expect(match, 'wrangler.jsonc lists the required secrets').not.toBeNull();
    const required = [...(match?.[1] ?? '').matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);
    expect(required).not.toContain('MCP_AUTH_TOKEN');
    // The secrets the tenant path cannot run without stay required.
    expect(required).toEqual(expect.arrayContaining(['ZOTERO_KEYRING', 'RENDER_TOKEN']));
  });
});
