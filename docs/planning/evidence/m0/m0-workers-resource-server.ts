import { OAuthResourceServer } from '@cloudflare/workers-oauth-provider';

interface Env {
  AUTH_SERVER: { validateToken(resource: string, token: string): Promise<unknown> };
}

const RESOURCE = 'http://127.0.0.1:10214/mcp';

const resourceServer = new OAuthResourceServer<Env, { userId: string }>({
  resourceMetadata: {
    resource: RESOURCE,
    authorization_servers: ['http://127.0.0.1:10213'],
  },
  requiredScopes: ['zotero.read'],
  validateToken: (env) => env.AUTH_SERVER.validateToken,
  handler: {
    fetch(_request, _env, ctx) {
      return Response.json({
        ok: true,
        props: ctx.props,
        auth: { audience: ctx.auth.audience, scope: ctx.auth.scope, expiresAt: ctx.auth.expiresAt, userId: ctx.auth.userId, clientId: ctx.auth.clientId },
      });
    },
  },
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    // Harness-only: call the authorization server's validateToken() over the service
    // binding exactly as OAuthResourceServer does, and report the raw result.
    if (url.pathname === '/__rpc/validate') {
      const resource = url.searchParams.get('resource') ?? '';
      const token = new URL(request.url).searchParams.get('token') ?? '';
      return env.AUTH_SERVER.validateToken(resource, token).then((result) =>
        Response.json({ resource, outcome: result === null ? null : (result as Record<string, unknown>) }),
      );
    }
    return resourceServer.fetch(request, env, ctx);
  },
};
