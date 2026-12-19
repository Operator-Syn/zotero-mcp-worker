import Provider from 'oidc-provider';

const ISSUER = 'http://127.0.0.1:10211';
const CANONICAL_RESOURCE = 'https://zotero-mcp.syn-forge.com/mcp';

const provider = new Provider(ISSUER, {
  jwks: undefined,
  clients: [],
  scopes: ['openid', 'offline_access', 'zotero.read'],
  claims: { openid: ['sub'] },
  features: {
    devInteractions: { enabled: true },
    registration: { enabled: true },
    resourceIndicators: {
      enabled: true,
      useGrantedResource: false,
      async defaultResource(_ctx, _client, oneOf) {
        return oneOf ?? CANONICAL_RESOURCE;
      },
      async getResourceServerInfo(_ctx, resourceIndicator) {
        return {
          scope: 'zotero.read',
          accessTokenFormat: 'jwt',
          accessTokenTTL: 300,
        };
      },
    },
    clientIdMetadataDocument: { enabled: true, ack: 'draft-03' },
  },
  findAccount(_ctx, id) {
    return {
      accountId: id,
      async claims() {
        return { sub: id };
      },
    };
  },
  cookies: { keys: ['spike-cookie-key-not-a-secret'] },
  pkce: { required: () => true },
});

provider.listen(10211, '127.0.0.1', () => {
  console.log('listening on http://127.0.0.1:10211');
});
