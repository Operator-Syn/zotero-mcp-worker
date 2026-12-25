import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { TOKEN } from '../helpers';
import { Browser, pkce } from '../helpers/oauth-harness';
import { approveInBrowser, hop, type LiveStack, startLiveStack } from './stack';

/**
 * The server and a stand-in Google on real sockets, driven the way Claude and ChatGPT drive them: discovery, then
 * registration, then the person at a browser (consent, Google, back), then the token endpoint, then `/mcp`. Nothing
 * passes between the client and the server but HTTP, so this is also the check that the pieces agree when no test
 * hands one to the other: the scheme and host the metadata names, the cookie the consent page sets, the redirect
 * Google is sent back to, the challenge a refused call carries.
 *
 * The in-process suites (`oauth-*.test.ts`) hold the detail; this holds that the whole path works over a network, and
 * that the refusals which matter most still refuse there. It is not Google and not a real connector: the stand-in
 * Google is `tests/helpers/google-stub.ts`, and the connector is `fetch`.
 */

// An app running on this computer, as Claude Code or `mcpjam` is. Nothing listens here; the test only reads where the
// browser would be sent.
const APP = 'http://127.0.0.1:53682/callback';

let stack: LiveStack;
beforeAll(async () => {
  // The static token is set and must stay inert: in this mode the server accepts only a sign-in.
  stack = await startLiveStack({ env: { MCP_AUTH_TOKEN: TOKEN } });
});
afterAll(async () => {
  await stack.stop();
});

const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${stack.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

async function register(
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; clientId: string; body: Record<string, unknown> }> {
  const response = await json('/oauth/register', {
    client_name: 'A live connector',
    redirect_uris: [APP],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    ...overrides,
  });
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, clientId: String(body.client_id ?? ''), body };
}

function authorizeUrl(clientId: string, challenge: string, overrides: Record<string, string | undefined> = {}): string {
  const params: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: APP,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'the-clients-state',
    resource: stack.resource,
    ...overrides,
  };
  const set = Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return `${stack.base}/authorize?${new URLSearchParams(set)}`;
}

interface TokenReply {
  status: number;
  body: { access_token?: string; refresh_token?: string; token_type?: string; expires_in?: number; error?: string };
}

async function token(fields: Record<string, string>): Promise<TokenReply> {
  const response = await fetch(`${stack.base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  return { status: response.status, body: (await response.json()) as TokenReply['body'] };
}

const listTools = (accessToken: string | null) =>
  fetch(`${stack.base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(accessToken === null ? {} : { authorization: `Bearer ${accessToken}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });

/** Registers, signs in as `stack.account` and returns the code the connector would be given. */
async function signIn(challenge: string, overrides: Record<string, string | undefined> = {}) {
  const { clientId } = await register();
  const result = await approveInBrowser(stack, authorizeUrl(clientId, challenge, overrides));
  return { clientId, ...result, code: result.location?.searchParams.get('code') ?? null };
}

describe('discovery, as a connector starts', () => {
  it('answers an unsigned call with a 401 that points at metadata that is there, and names this address', async () => {
    const refused = await listTools(null);
    expect(refused.status).toBe(401);
    const challenge = refused.headers.get('www-authenticate') ?? '';
    const pointer = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? '';
    expect(pointer).toBe(`${stack.base}/.well-known/oauth-protected-resource/mcp`);

    const resource = await fetch(pointer);
    expect(resource.status).toBe(200);
    expect(await resource.json()).toMatchObject({ resource: stack.resource, authorization_servers: [stack.base] });

    const server = await fetch(`${stack.base}/.well-known/oauth-authorization-server`);
    expect(server.status).toBe(200);
    const metadata = (await server.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: stack.base,
      authorization_endpoint: `${stack.base}/authorize`,
      token_endpoint: `${stack.base}/oauth/token`,
      registration_endpoint: `${stack.base}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe('a connector that signs in', () => {
  it('goes from registration to a working tools/list, then refreshes, and a replayed code withdraws what it issued', async () => {
    const registered = await register({ client_name: 'Live connector' });
    expect(registered.status).toBe(201);
    const challenge = pkce();

    const signed = await approveInBrowser(stack, authorizeUrl(registered.clientId, challenge.challenge));
    expect(signed.page).toContain('Live connector');
    expect(signed.page).toContain('127.0.0.1');
    expect(signed.location?.origin).toBe('http://127.0.0.1:53682');
    // Everything the connector needs to trust the answer: its own state back, and who issued it (RFC 9207).
    expect(signed.location?.searchParams.get('state')).toBe('the-clients-state');
    expect(signed.location?.searchParams.get('iss')).toBe(stack.base);
    const code = signed.location?.searchParams.get('code') ?? '';
    expect(code).not.toBe('');

    const exchange = {
      grant_type: 'authorization_code',
      client_id: registered.clientId,
      redirect_uri: APP,
      code,
      code_verifier: challenge.verifier,
      resource: stack.resource,
    };
    const tokens = await token(exchange);
    expect(tokens.status).toBe(200);
    expect(tokens.body.token_type?.toLowerCase()).toBe('bearer');
    expect(tokens.body.expires_in).toBeLessThanOrEqual(3600);
    const access = tokens.body.access_token ?? '';
    const refresh = tokens.body.refresh_token ?? '';
    expect(access).not.toBe('');
    expect(refresh).not.toBe('');

    const listed = await listTools(access);
    expect(listed.status).toBe(200);
    const tools = ((await listed.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.length).toBe(20);

    // A refresh gives a new pair, and an older refresh token stops working once a newer one has been used.
    const refreshed = await token({
      grant_type: 'refresh_token',
      client_id: registered.clientId,
      refresh_token: refresh,
    });
    expect(refreshed.status).toBe(200);
    const next = refreshed.body.refresh_token ?? '';
    expect(next).not.toBe(refresh);
    expect((await listTools(refreshed.body.access_token ?? '')).status).toBe(200);
    const second = await token({ grant_type: 'refresh_token', client_id: registered.clientId, refresh_token: next });
    expect(second.status).toBe(200);
    const stale = await token({ grant_type: 'refresh_token', client_id: registered.clientId, refresh_token: refresh });
    expect(stale.status).toBe(400);
    expect(stale.body.error).toBe('invalid_grant');

    // The code was worth one exchange, and a second try is read as a stolen code: what it issued goes with it.
    const again = await token(exchange);
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');
    expect((await listTools(access)).status).toBe(401);
    expect((await listTools(second.body.access_token ?? '')).status).toBe(401);
  });
});

describe('what the server refuses, over the network', () => {
  it('does not take the static token that is still in its environment', async () => {
    const response = await listTools(TOKEN);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('does not take a token that is not its own, or one that is not a token', async () => {
    for (const bad of ['x'.repeat(40), 'a:b:c', `${'a'.repeat(5000)}`]) {
      expect((await listTools(bad)).status).toBe(401);
    }
  });

  it('serves nobody who reached it under another name', async () => {
    const response = await fetch(`${stack.base}/.well-known/oauth-authorization-server`, {
      headers: { Host: 'evil.example' },
    });
    expect(response.status).toBe(403);
    const registration = await fetch(`${stack.base}/oauth/register`, {
      method: 'POST',
      headers: { Host: 'evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [APP] }),
    });
    expect(registration.status).toBe(403);
  });

  it('does not let a client register an address of its own to be sent the access to', async () => {
    for (const redirect of [
      'https://evil.example/callback',
      'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai.evil.example/x',
    ]) {
      const registered = await register({ redirect_uris: [redirect] });
      expect(registered.status).toBe(400);
      expect(String(registered.body.error)).toMatch(/^invalid_(redirect_uri|client_metadata)$/);
    }
  });

  it('refuses an authorization request with no PKCE, or one for another resource, and sends no code', async () => {
    const { clientId } = await register();
    const { challenge } = pkce();
    for (const overrides of [
      { code_challenge: undefined, code_challenge_method: undefined },
      { code_challenge_method: 'plain' },
      { resource: 'https://other.example/mcp' },
    ]) {
      const attempt = await approveInBrowser(stack, authorizeUrl(clientId, challenge, overrides));
      const reply =
        attempt.location ??
        (attempt.last.headers.get('location') ? new URL(attempt.last.headers.get('location') ?? '', stack.base) : null);
      expect(reply?.searchParams.has('code') ?? false).toBe(false);
      expect(attempt.page).not.toContain('name="handle"');
    }
  });

  it('refuses a code with the wrong verifier, which leaves it good for the client that has the right one', async () => {
    const challenge = pkce();
    const signed = await signIn(challenge.challenge);
    expect(signed.code).not.toBeNull();
    const base = {
      grant_type: 'authorization_code',
      client_id: signed.clientId,
      redirect_uri: APP,
      code: signed.code ?? '',
    };
    const wrong = await token({ ...base, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('invalid_grant');
    expect(wrong.body.access_token).toBeUndefined();
    const right = await token({ ...base, code_verifier: challenge.verifier });
    expect(right.status).toBe(200);
  });

  it('gives no code to an account that is not on the list, and logs that it was refused, not who', async () => {
    stack.account = { sub: 'someone-else', email: 'stranger@example.com' };
    try {
      const { challenge } = pkce();
      const signed = await signIn(challenge);
      expect(signed.location).toBeNull();
      expect(signed.code).toBeNull();
      expect(signed.last.status).toBe(403);
      expect(await signed.last.text()).toContain('not allowed');
      expect(stack.logs.join('\n')).toContain('not on the allow-list');
      // The log says that someone was refused, never who.
      expect(stack.logs.join('\n')).not.toContain('stranger@example.com');
    } finally {
      stack.account = { sub: '110169484474386276334', email: 'owner@example.com' };
    }
  });

  it('refuses a return from Google that this browser did not start', async () => {
    const forged = await fetch(`${stack.base}/oauth/google/callback?code=made-up&state=made-up`, {
      redirect: 'manual',
    });
    expect(forged.status).toBeGreaterThanOrEqual(400);
    expect(forged.headers.get('location')).toBeNull();
    expect(await forged.text()).not.toContain('made-up');
  });

  it('serves a consent page that cannot be framed or cached', async () => {
    const { clientId } = await register();
    const page = await fetch(authorizeUrl(clientId, pkce().challenge));
    expect(page.status).toBe(200);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('cache-control')).toContain('no-store');
  });

  it('accepts a decision only from the browser that was shown the page', async () => {
    const { clientId } = await register();
    const shown = await hop(stack, new Browser(), authorizeUrl(clientId, pkce().challenge));
    const handle = /name="handle" value="([^"]+)"/.exec(await shown.text())?.[1] ?? '';
    expect(handle).not.toBe('');
    // Another browser, with no consent cookie, replays the handle.
    const stranger = await fetch(`${stack.base}/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: stack.base },
      body: new URLSearchParams({ handle, decision: 'approve' }),
    });
    expect(stranger.status).toBe(400);
    expect(stranger.headers.get('location')).toBeNull();
  });
});
