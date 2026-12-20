# The authorization server

Eisora's authorization server. It is the only place a person signs in, and the only place Google credentials exist. It issues OAuth 2.1 access tokens for the MCP resource at `https://zotero-mcp.syn-forge.com/mcp`; the MCP Worker accepts those tokens through a Service Binding to `validateToken` and never sees a Google credential.

- Production issuer: `https://auth.syn-forge.com` (the `ISSUER` var)
- Source: `apps/auth/src/index.ts`
- Tests: `apps/auth/tests/oauth.test.ts`, in workerd with Google stubbed

## How a client discovers it

An unauthenticated MCP request is answered with a `401` whose `WWW-Authenticate` names the protected-resource metadata. From there the client reads the authorization server's RFC 8414 document:

```
GET https://auth.syn-forge.com/.well-known/oauth-authorization-server
```

It names `authorization_endpoint` (`/authorize`), `token_endpoint` (`/oauth/token`), `registration_endpoint` (`/oauth/register`), and `code_challenge_methods_supported: ["S256"]`. There is no OpenID discovery variant; this is an OAuth authorization server, not an OpenID provider.

Registration is Dynamic Client Registration (RFC 7591): `POST /oauth/register` returns `201` with a public client and no `client_secret`. Client ID Metadata Documents are deliberately off — M0 measured the flag but never resolved a real `https` document, and an advertised mechanism we cannot prove is worse than one we can.

## The sign-in flow

1. `GET /authorize` is parsed by the provider's `parseAuthRequest()`, which validates the client, redirect URI, response type and S256 PKCE.
2. The browser is redirected to Google with a signed, ten-minute `state` carrying the original authorization request and a nonce.
3. `GET /auth/google/callback` verifies the state, exchanges the code at Google, verifies the ID token (signature, issuer, audience, expiry, nonce), and creates or refreshes the account row.
4. The consent page names the client, the redirect host and each scope. `completeAuthorization()` runs only after **Allow**.
5. The client receives its `code`, its `state`, and the RFC 9207 `iss`.

## Scopes

| Scope            | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| `zotero.read`    | Read your Zotero library                                |
| `zotero.write`   | Make changes to your Zotero library                     |
| `offline_access` | Stay connected after this session ends (refresh tokens) |

The consent page states the first two in exactly those words. A client may request a subset; the server grants what was requested.

## Storage

`OAUTH_KV` holds registered clients, grants, authorization codes and hashed tokens. Losing it invalidates every client and grant at once. `DB` is the shared D1 database; this Worker writes only `accounts`, keyed by `(auth_issuer, auth_subject)` with the email refreshed on each sign-in. Migration `0004_accounts.sql` adds that email and `updated_at`; `0001`-`0003` are append-only history.

## Run it locally

```bash
bun install                                   # from the repository root
cp apps/auth/.dev.vars.example apps/auth/.dev.vars
# fill GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, and point ISSUER at the local origin
bun run --cwd apps/auth dev                   # http://127.0.0.1:8788
```

Add `http://127.0.0.1:8788/auth/google/callback` to the Google OAuth client's authorized redirect URIs. No Cloudflare account, KV namespace or deployment is needed for the tests: `bun run --cwd apps/auth test` runs in workerd with local KV and D1 and stubs Google.
