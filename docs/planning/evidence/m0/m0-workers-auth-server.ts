import { AuthorizationError, OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider';
import { WorkerEntrypoint } from 'cloudflare:workers';

interface Env {
  OAUTH_KV: KVNamespace;
}

const ISSUER = 'http://127.0.0.1:10213';
const RESOURCES = ['http://127.0.0.1:10214/mcp', 'http://127.0.0.1:10214/other'];

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: ISSUER,
  resources: RESOURCES,
  scopesSupported: ['zotero.read', 'zotero.write', 'offline_access'],
  clientRegistrationEndpoint: '/oauth/register',
  accessTokenTTL: 60,
  refreshTokenTTL: 3600,
});

export default class AuthServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const url = new URL(request.url);

    // Harness-only: auto-approve the consent step so a script can drive the flow.
    if (url.pathname === '/authorize') {
      const api = authorizationServer.getOAuthApi(this.env);
      try {
        const authRequest = await api.parseAuthRequest(request);
        const { redirectTo } = await api.completeAuthorization({
          request: authRequest,
          userId: 'harness-user',
          metadata: { harness: 'm0-workers' },
          scope: authRequest.scope,
          props: { userId: 'harness-user', harness: 'm0-workers' },
        });
        return Response.redirect(redirectTo, 302);
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
        return Response.json({ error: error.code, error_description: error.message }, { status: 400 });
      }
    }

    // Harness-only: pre-registered client, as application code would create it.
    if (url.pathname === '/__seed-client' && request.method === 'POST') {
      const body = (await request.json()) as Record<string, unknown>;
      const client = await authorizationServer.getOAuthApi(this.env).createClient(body);
      return Response.json(client);
    }

    // Harness-only: KV inventory, proof that raw tokens are not stored.
    if (url.pathname === '/__kv') {
      const needle = url.searchParams.get('needle') ?? '';
      const listed = await this.env.OAUTH_KV.list({ limit: 1000 });
      const matching: string[] = [];
      for (const key of listed.keys) {
        const value = await this.env.OAUTH_KV.get(key.name);
        if (needle && (key.name.includes(needle) || (value ?? '').includes(needle))) {
          matching.push(key.name);
        }
      }
      return Response.json({
        keys: listed.keys.map((k) => k.name),
        list_complete: listed.list_complete,
        needle_present_in_kv: matching.length > 0,
        matching_keys: matching,
      });
    }

    return authorizationServer.fetch(request, this.env, this.ctx);
  }

  validateToken(resource: string, token: string) {
    return authorizationServer.validateToken(resource, token, this.env);
  }
}
