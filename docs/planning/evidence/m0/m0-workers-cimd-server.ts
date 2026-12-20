import { AuthorizationError, OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider';
import { WorkerEntrypoint } from 'cloudflare:workers';

interface Env {
  OAUTH_KV: KVNamespace;
}

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: 'http://127.0.0.1:10217',
  resources: ['http://127.0.0.1:10214/mcp'],
  scopesSupported: ['zotero.read', 'offline_access'],
  clientRegistrationEndpoint: '/oauth/register',
  clientIdMetadataDocumentEnabled: true,
});

export default class CimdServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') {
      try {
        const api = authorizationServer.getOAuthApi(this.env);
        const authRequest = await api.parseAuthRequest(request);
        return Response.json({ parsed: true, authRequest });
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        return Response.json({ error: error.code, error_description: error.message }, { status: 400 });
      }
    }
    return authorizationServer.fetch(request, this.env, this.ctx);
  }
}
