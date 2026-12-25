import { describe, expect, it } from 'bun:test';
import { OAUTH_LIMITS, RateLimits } from '../src/oauth/limits';
import { CHATGPT_CALLBACK, CLAUDE_CALLBACK, type Harness, withHarness } from './helpers/oauth-harness';

/**
 * Anyone who can reach this server can register a client: that is how Claude and ChatGPT find out who to talk to, and
 * they have no credential yet. So registration is where a stranger gets to write to disk, and it is bounded on every
 * side: who may be redirected to, how much is read, how many in a row, and how much can ever be stored.
 */

const refusal = /^invalid_(redirect_uri|client_metadata)$/;

/** Registers and, whatever the answer, reports whether anything was written. */
async function attempt(h: Harness, metadata: Record<string, unknown>) {
  const before = h.oauthStore.size;
  const response = await h.json('/oauth/register', metadata);
  const body = (await response.json()) as Record<string, unknown>;
  return { response, body, stored: h.oauthStore.size - before };
}

describe('who may register', () => {
  it('Claude, as its connector documentation says it registers', () =>
    withHarness(async (h) => {
      const { status, body } = await h.register();
      expect(status).toBe(201);
      expect(body.client_id).toMatch(/^[A-Za-z0-9_-]{16}$/);
      expect(body.redirect_uris).toEqual([CLAUDE_CALLBACK]);
      expect(body.token_endpoint_auth_method).toBe('none');
      expect(body).not.toHaveProperty('client_secret');
    }));

  it('ChatGPT, on either of its two redirect addresses', () =>
    withHarness(async (h) => {
      for (const uri of [CHATGPT_CALLBACK, 'https://chatgpt.com/connector/oauth/AbC123_xyz']) {
        const { status, body } = await h.register({ client_name: 'ChatGPT', redirect_uris: [uri] });
        expect(status).toBe(201);
        expect(body.redirect_uris).toEqual([uri]);
      }
    }));

  it('an app on this computer, for Claude Code and the tools that test connectors', () =>
    withHarness(async (h) => {
      for (const uri of [
        'http://127.0.0.1:6274/oauth/callback',
        'http://localhost:33418/callback',
        'http://[::1]:8080/cb',
      ]) {
        expect((await h.register({ redirect_uris: [uri] })).status).toBe(201);
      }
    }));

  it('a host the operator added, and only that one', () =>
    withHarness(
      async (h) => {
        expect((await h.register({ redirect_uris: ['https://app.example.org/callback'] })).status).toBe(201);
        expect((await h.register({ redirect_uris: ['https://other.example.org/callback'] })).status).toBe(400);
      },
      { env: { OAUTH_REDIRECT_HOSTS: 'app.example.org' } },
    ));

  it('gives a client that asks for a secret one, once, and keeps only its hash', () =>
    withHarness(async (h) => {
      const { status, body } = await h.register({ token_endpoint_auth_method: 'client_secret_post' });
      expect(status).toBe(201);
      const secret = String(body.client_secret);
      expect(secret.length).toBeGreaterThanOrEqual(32);
      const files = await Promise.all(
        (await h.oauthStore.list({ prefix: 'client:' })).keys.map((key) => h.oauthStore.get(key.name)),
      );
      expect(files.join('')).not.toContain(secret);
    }));
});

describe('where a client may be sent', () => {
  it.each([
    ['another site', 'https://evil.example/cb'],
    ['a site that starts with the right name', 'https://claude.ai.evil.example/cb'],
    ['a site that ends with the right name', 'https://notclaude.ai/cb'],
    ['a subdomain of a right name', 'https://evil.claude.ai/cb'],
    ['the right name hidden in the path', 'https://evil.example/https://claude.ai/cb'],
    ['the right name before an @', 'https://claude.ai@evil.example/cb'],
    ['the right name after an @', 'https://evil.example@claude.ai/cb'],
    ['the right name with a different port', 'https://claude.ai:8443/cb'],
    ['the right name as an absolute name with a dot', 'https://claude.ai./cb'],
    ['the right name over plain http', 'http://claude.ai/api/mcp/auth_callback'],
    ['the right name with a fragment', 'https://claude.ai/api/mcp/auth_callback#x'],
    ['another host over plain http', 'http://evil.example/cb'],
    ['a private network address', 'http://10.0.0.5/cb'],
    ['the cloud metadata address', 'http://169.254.169.254/latest/meta-data'],
    ['the unspecified address', 'http://0.0.0.0/cb'],
    ['a script', 'javascript:alert(1)'],
    ['a data document', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
    ['a file', 'file:///etc/passwd'],
    ['another protocol', 'ftp://claude.ai/cb'],
    ['an app scheme', 'cursor://anysphere.cursor-mcp/oauth/callback'],
    ['something that is not an address', 'not a url'],
    ['nothing', ''],
    ['a very long address', `https://claude.ai/${'a'.repeat(3000)}`],
  ])('refuses %s', (_name, uri) =>
    withHarness(async (h) => {
      const { response, body, stored } = await attempt(h, { client_name: 'x', redirect_uris: [uri] });
      expect(response.status).toBe(400);
      expect(String(body.error)).toMatch(refusal);
      expect(stored).toBe(0);
    }),
  );

  it('refuses the whole registration when one address in the list is bad', () =>
    withHarness(async (h) => {
      const { response, stored } = await attempt(h, {
        client_name: 'x',
        redirect_uris: [CLAUDE_CALLBACK, 'https://evil.example/cb'],
      });
      expect(response.status).toBe(400);
      expect(stored).toBe(0);
    }));

  it.each([
    ['no list', {}],
    ['an empty list', { redirect_uris: [] }],
    ['a list that is a string', { redirect_uris: CLAUDE_CALLBACK }],
    ['a list with something that is not an address in it', { redirect_uris: [CLAUDE_CALLBACK, 7] }],
    ['a list of six', { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://claude.ai/cb/${i}`) }],
  ])('refuses %s', (_name, extra) =>
    withHarness(async (h) => {
      const { response, stored } = await attempt(h, { client_name: 'x', ...extra });
      expect(response.status).toBe(400);
      expect(stored).toBe(0);
    }),
  );

  it('reads the right name in capitals as the right name, because a browser does, and keeps the address as given so it still matches exactly', () =>
    withHarness(async (h) => {
      const { status, body } = await h.register({ redirect_uris: ['https://CLAUDE.AI/api/mcp/auth_callback'] });
      expect(status).toBe(201);
      expect(body.redirect_uris).toEqual(['https://CLAUDE.AI/api/mcp/auth_callback']);
    }));
});

describe('what else a registration may ask for', () => {
  it.each([
    ['a way to fetch its keys from an address it names', { jwks_uri: 'http://169.254.169.254/keys' }],
    ['keys of its own', { jwks: { keys: [] } }],
    ['a signed statement that nothing here would check', { software_statement: 'a.b.c' }],
    ['private key sign-in', { token_endpoint_auth_method: 'private_key_jwt', jwks_uri: 'https://claude.ai/keys' }],
    ['a grant that has no user in it', { grant_types: ['client_credentials'] }],
    ['the implicit grant', { grant_types: ['implicit'], response_types: ['token'] }],
    ['a name longer than any app has', { client_name: 'n'.repeat(201) }],
    ['a name that is not text', { client_name: { a: 1 } }],
  ])('refuses %s', (_name, extra) =>
    withHarness(async (h) => {
      const { response, stored } = await attempt(h, {
        client_name: 'x',
        redirect_uris: [CLAUDE_CALLBACK],
        ...extra,
      });
      expect(response.status).toBe(400);
      expect(stored).toBe(0);
    }),
  );

  it('keeps a hostile name as it is, to be made harmless where it is shown', () =>
    withHarness(async (h) => {
      const hostile = '<script>alert(1)</script>"><img src=x onerror=alert(1)>';
      const { status, body } = await h.register({ client_name: hostile });
      expect(status).toBe(201);
      expect(body.client_name).toBe(hostile);
    }));
});

describe('how much is read and how much is kept', () => {
  it('reads at most sixteen kilobytes, counting what arrives rather than trusting what is declared', () =>
    withHarness(async (h) => {
      const big = JSON.stringify({
        client_name: 'x',
        redirect_uris: [CLAUDE_CALLBACK],
        contacts: ['a'.repeat(100_000)],
      });
      const before = h.oauthStore.size;
      const honest = await h.send('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: big,
      });
      expect(honest.status).toBe(413);
      const lying = await h.send('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '40' },
        body: big,
      });
      expect(lying.status).toBe(413);
      expect(h.oauthStore.size).toBe(before);
    }));

  it.each([
    ['text that is not JSON', 'not json'],
    ['JSON that is not an object', '[1,2,3]'],
    ['JSON that is a string', '"hello"'],
    ['nothing', ''],
  ])('refuses %s', (_name, body) =>
    withHarness(async (h) => {
      const response = await h.json('/oauth/register', body);
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(((await response.json()) as { error: string }).error).toMatch(/^invalid_/);
    }),
  );

  it('allows only POST', () =>
    withHarness(async (h) => {
      for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
        const response = await h.send('/oauth/register', { method });
        expect(response.status).toBe(405);
      }
    }));

  it('stops answering when the store is full, with a retryable error and no damage to what is there', () =>
    withHarness(
      async (h) => {
        const first = await h.register();
        expect(first.status).toBe(201);
        const second = await h.register();
        expect(second.status).toBe(201);
        const full = await h.json('/oauth/register', { client_name: 'x', redirect_uris: [CLAUDE_CALLBACK] });
        expect(full.status).toBe(503);
        expect(((await full.json()) as { error: string }).error).toBe('temporarily_unavailable');
        expect(h.logs.join('\n')).toContain('the OAuth store is full');
        // What was registered is still there.
        expect(await h.oauthStore.get(`client:${first.clientId}`)).not.toBeNull();
        expect(await h.oauthStore.get(`client:${second.clientId}`)).not.toBeNull();
      },
      { storeLimits: { maxEntries: 2 } },
    ));
});

describe('how fast', () => {
  it('lets ten register at once, then one every half minute, and says how long to wait', () => {
    let clock = 1_000_000;
    return withHarness(
      async (h) => {
        for (let i = 0; i < OAUTH_LIMITS.register.capacity; i += 1) expect((await h.register()).status).toBe(201);
        const before = h.oauthStore.size;
        const refused = await h.json('/oauth/register', { client_name: 'x', redirect_uris: [CLAUDE_CALLBACK] });
        expect(refused.status).toBe(429);
        expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(30);
        expect(((await refused.json()) as { error: string }).error).toBe('temporarily_unavailable');
        expect(h.oauthStore.size).toBe(before);

        clock += 31_000;
        expect((await h.register()).status).toBe(201);
        expect((await h.json('/oauth/register', { client_name: 'x', redirect_uris: [CLAUDE_CALLBACK] })).status).toBe(
          429,
        );
      },
      { rates: new RateLimits(OAUTH_LIMITS, () => clock) },
    );
  });

  it('counts a refused registration against the budget, so a flood of bad ones cannot go on for free', () => {
    const clock = 1_000_000;
    return withHarness(
      async (h) => {
        for (let i = 0; i < OAUTH_LIMITS.register.capacity; i += 1) {
          const bad = await h.json('/oauth/register', { client_name: 'x', redirect_uris: ['https://evil.example/cb'] });
          expect(bad.status).toBe(400);
        }
        expect((await h.register()).status).toBe(429);
      },
      { rates: new RateLimits(OAUTH_LIMITS, () => clock) },
    );
  });
});
