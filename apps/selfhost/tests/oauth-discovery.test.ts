import { describe, expect, it } from 'bun:test';
import { TOKEN } from './helpers';
import { BASE, RESOURCE, withHarness } from './helpers/oauth-harness';

/**
 * What a connector can learn about this server before it has any credential, and what it is told when it tries a
 * protected call without one. Both are public by design (RFC 9728, RFC 8414) and must say only this server's public
 * name, whichever name the request arrived under.
 */

const PRM = '/.well-known/oauth-protected-resource/mcp';
const BARE_PRM = '/.well-known/oauth-protected-resource';
const AUTH_SERVER = '/.well-known/oauth-authorization-server';
/** What the provider library answers when no credential came, and (RFC 6750) when one did and was refused. */
const NO_CREDENTIAL = `Bearer realm="OAuth", resource_metadata="${BASE}${PRM}"`;
const REFUSED_CREDENTIAL = `${NO_CREDENTIAL}, error="invalid_token"`;

describe('what the server publishes', () => {
  it('names the one resource it protects and the one server that signs people in for it', () =>
    withHarness(async (h) => {
      const response = await h.send(PRM);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [BASE],
        bearer_methods_supported: ['header'],
      });
    }));

  it('serves the same resource metadata at the bare well-known path, which OpenAI’s guide names and a client may try first', () =>
    withHarness(async (h) => {
      const named = await h.send(PRM);
      for (const method of ['GET', 'HEAD']) {
        const bare = await h.send(BARE_PRM, { method });
        expect(bare.status).toBe(200);
        expect(bare.headers.get('content-type')).toContain('application/json');
        // The same document, so the `resource` in it is the one address a client was told to connect to.
        if (method === 'GET') expect(await bare.text()).toBe(await named.clone().text());
      }
      // Under another name it still says this server's public name, and a write is refused as it is at the other path.
      const other = await h.send(BARE_PRM, { headers: { host: 'localhost:8765' } });
      expect(await other.text()).toBe(await named.text());
      const posted = await h.send(BARE_PRM, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      });
      expect(posted.status).toBe(405);
    }));

  it('describes the authorization server as the code flow with S256 PKCE and nothing weaker', () =>
    withHarness(async (h) => {
      const response = await h.send(AUTH_SERVER);
      expect(response.status).toBe(200);
      const meta = (await response.json()) as Record<string, unknown>;
      expect(meta.issuer).toBe(BASE);
      expect(meta.authorization_endpoint).toBe(`${BASE}/authorize`);
      expect(meta.token_endpoint).toBe(`${BASE}/oauth/token`);
      expect(meta.registration_endpoint).toBe(`${BASE}/oauth/register`);
      expect(meta.code_challenge_methods_supported).toEqual(['S256']);
      expect(meta.response_types_supported).toEqual(['code']);
      expect(meta.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
      // Claude and ChatGPT use this to know the redirect carries `iss` (RFC 9207).
      expect(meta.authorization_response_iss_parameter_supported).toBe(true);
      // Client ID metadata documents make this server fetch a URL a stranger names. Registration is used instead.
      expect(meta.client_id_metadata_document_supported).toBe(false);
      expect(meta.token_endpoint_auth_methods_supported).toContain('none');
      expect(JSON.stringify(meta)).not.toMatch(/http:\/\/|localhost|127\.0\.0\.1/);
    }));

  it('answers in terms of its public name whatever name the request arrived under', () =>
    withHarness(async (h) => {
      for (const path of [PRM, AUTH_SERVER]) {
        const viaProxy = await (await h.send(path)).text();
        const direct = await (await h.send(path, { headers: { host: 'localhost:8765' } })).text();
        expect(direct).toBe(viaProxy);
        expect(direct).not.toContain('localhost');
      }
    }));

  it('serves a HEAD request without a body, and refuses to be written to', () =>
    withHarness(async (h) => {
      const head = await h.send(PRM, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
      for (const path of [PRM, AUTH_SERVER]) {
        const posted = await h.send(path, {
          method: 'POST',
          body: '{}',
          headers: { 'content-type': 'application/json' },
        });
        expect(posted.status).toBe(405);
      }
    }));

  it('says nothing for a well-known path it does not serve, so a client can try the next one', () =>
    withHarness(async (h) => {
      for (const path of [
        '/.well-known/openid-configuration',
        '/.well-known/oauth-protected-resource/other',
        '/.well-known/oauth-protected-resource/mcp/extra',
        '/.well-known/oauth-protected-resource/',
        '/.well-known/oauth-authorization-server/mcp',
        '/.well-known/',
        '/.well-known/..%2f..%2fetc%2fpasswd',
      ]) {
        const response = await h.send(path);
        expect(response.status).toBe(404);
        expect(response.headers.get('www-authenticate')).toBeNull();
      }
    }));

  it('adds the headers no response of this server goes without', () =>
    withHarness(async (h) => {
      for (const path of [PRM, AUTH_SERVER]) {
        const response = await h.send(path);
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('cache-control')).toContain('no-store');
      }
    }));
});

describe('a protected call with no usable credential', () => {
  it('is a 401 that points at the resource metadata, and says the same thing every time', () =>
    withHarness(async (h) => {
      const attempts: Array<[Record<string, string>, string]> = [
        [{}, NO_CREDENTIAL],
        [{ authorization: 'Bearer' }, NO_CREDENTIAL],
        [{ authorization: 'Basic b3duZXI6cGFzcw==' }, NO_CREDENTIAL],
        [{ authorization: 'Bearer nope' }, REFUSED_CREDENTIAL],
        [{ authorization: `Bearer ${'a'.repeat(5000)}` }, REFUSED_CREDENTIAL],
        [{ authorization: 'Bearer a:b:c' }, REFUSED_CREDENTIAL],
        // The static token is not accepted in this mode: to this server it is one more token that is not its own.
        [{ authorization: `Bearer ${TOKEN}` }, REFUSED_CREDENTIAL],
      ];
      const seen = new Set<string>();
      for (const [headers, challenge] of attempts) {
        const response = await h.send('/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe(challenge);
        seen.add(await response.text());
      }
      expect([...seen]).toEqual(['{"error":"Unauthorized"}']);
    }));

  it('is not helped by putting a token in the address', () =>
    withHarness(async (h) => {
      const { tokens } = await h.connect();
      const response = await h.send(`/mcp?access_token=${tokens.access}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(response.status).toBe(401);
    }));

  it('keeps every other path behind the credential, apart from the ones that exist to get one', () =>
    withHarness(async (h) => {
      expect((await h.send('/health')).status).toBe(200);
      for (const path of ['/mcp', '/', '/anything', '/oauth', '/oauth/google', '/admin', '/authorize/extra']) {
        const response = await h.send(path);
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe(NO_CREDENTIAL);
      }
    }));
});

describe('Host and Origin come first', () => {
  it('refuses a name this server does not answer to, on every path it serves itself', () =>
    withHarness(async (h) => {
      for (const path of [
        PRM,
        AUTH_SERVER,
        '/authorize',
        '/oauth/token',
        '/oauth/register',
        '/oauth/google/callback',
      ]) {
        const response = await h.send(path, { headers: { host: 'evil.example' } });
        expect(response.status).toBe(403);
      }
    }));

  it('refuses a cross-origin browser call, so no page can register clients or ask for tokens through a visitor', () =>
    withHarness(async (h) => {
      const before = h.oauthStore.size;
      const registered = await h.json(
        '/oauth/register',
        { client_name: 'x', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] },
        { origin: 'https://evil.example' },
      );
      expect(registered.status).toBe(403);
      const token = await h.form(
        '/oauth/token',
        { grant_type: 'refresh_token' },
        { headers: { origin: 'https://evil.example' } },
      );
      expect(token.status).toBe(403);
      expect(h.oauthStore.size).toBe(before);
    }));
});

describe('which credentials a mode accepts', () => {
  it('oauth mode: the static token is not accepted, and the server has no way to read one', () =>
    withHarness(async (h) => {
      expect((await h.mcp(TOKEN)).status).toBe(401);
      expect(h.authenticator.accepts.staticToken).toBe(false);
    }));

  it('both mode: the static token works as it always did, an OAuth token works too, and everything else is refused', () =>
    withHarness(async (h) => {
      const both = await h.restart({ MCP_AUTH_MODE: 'both', MCP_AUTH_TOKEN: TOKEN });
      expect(both.authenticator.accepts.staticToken).toBe(true);

      const withStatic = await both.mcp(TOKEN);
      expect(withStatic.status).toBe(200);
      const body = (await withStatic.json()) as { result: { tools: unknown[] } };
      expect(body.result.tools.length).toBe(20);

      const { tokens } = await both.connect();
      expect((await both.mcp(tokens.access)).status).toBe(200);

      const wrong = await both.mcp(`${TOKEN.slice(0, -1)}0`);
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get('www-authenticate')).toBe(REFUSED_CREDENTIAL);
      const none = await both.mcp(null);
      expect(none.status).toBe(401);
      expect(none.headers.get('www-authenticate')).toBe(NO_CREDENTIAL);
      // Discovery is on in this mode too, or a connector could never start.
      expect((await both.send(PRM)).status).toBe(200);
    }));

  it('both mode: a wrong credential and none get the same body, and the challenge says only which of the two it was', () =>
    withHarness(async (h) => {
      const both = await h.restart({ MCP_AUTH_MODE: 'both', MCP_AUTH_TOKEN: TOKEN });
      const none = await both.mcp(null);
      const wrong = await both.mcp('x'.repeat(40));
      expect(await none.text()).toBe(await wrong.text());
      expect(none.headers.get('www-authenticate')).toBe(NO_CREDENTIAL);
      expect(wrong.headers.get('www-authenticate')).toBe(REFUSED_CREDENTIAL);
    }));
});
