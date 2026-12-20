import { AuthorizationError, OAuthProvider, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';

interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
}

const defaultHandler = {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') {
      try {
        const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: authRequest,
          userId: 'combined-user',
          metadata: { harness: 'm0-workers-combined' },
          scope: authRequest.scope,
          props: { userId: 'combined-user' },
        });
        return Response.redirect(redirectTo, 302);
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
        return Response.json({ error: error.code, error_description: error.message }, { status: 400 });
      }
    }
    return new Response('not found', { status: 404 });
  },
};

const apiHandler = {
  fetch(_request: Request, _env: Env, ctx: ExecutionContext<{ userId: string }>) {
    return Response.json({
      ok: true,
      role: 'same-worker',
      props: ctx.props,
      auth: { audience: ctx.auth.audience, scope: ctx.auth.scope, userId: ctx.auth.userId, clientId: ctx.auth.clientId },
    });
  },
};

export default new OAuthProvider<Env>({
  apiRoute: '/mcp',
  apiHandler,
  defaultHandler,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/oauth/token',
  clientRegistrationEndpoint: '/oauth/register',
  scopesSupported: ['zotero.read', 'zotero.write', 'offline_access'],
  resourceMetadata: {
    resource: 'http://127.0.0.1:10215/mcp',
    authorization_servers: ['http://127.0.0.1:10215'],
  },
  requiredScopes: ['zotero.read'],
});
