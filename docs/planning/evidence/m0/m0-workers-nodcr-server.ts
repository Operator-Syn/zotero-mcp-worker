import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider';
import { WorkerEntrypoint } from 'cloudflare:workers';

interface Env {
  OAUTH_KV: KVNamespace;
}

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: 'http://127.0.0.1:10216',
  resources: ['http://127.0.0.1:10214/mcp'],
  scopesSupported: ['zotero.read', 'offline_access'],
});

export default class NoDcrServer extends WorkerEntrypoint<Env> {
  fetch(request: Request) {
    return authorizationServer.fetch(request, this.env, this.ctx);
  }
}
