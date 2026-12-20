# Two credentials, one gate

This Worker accepts more than one kind of bearer. Which credential answered is
decided before the gate runs, and the gate's refusals are the same either way.

## The credentials

| Credential          | Shape                              | Issued by                                     | What proves it                                                 | What it can do                                             |
| ------------------- | ---------------------------------- | --------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------- |
| OAuth access token  | `<accountId>:<grantId>:<secret>`   | `apps/auth`                                   | `AUTH.validateToken(resource, token)` over the Service Binding | Its scopes, then the tenant's own policy                   |
| Tenant bearer token | any string outside the OAuth shape | `apps/mcp/scripts/provision-tenant.mjs`       | SHA-256 row in `tenant_tokens`                                 | Read and write, bounded by the tenant's `writes_opt_in`    |
| Access token        | `zmcp_<43 base64url characters>`   | the dashboard (`POST /connect/tokens/create`) | SHA-256 row in `tenant_tokens` with an `id`                    | Read and write, bounded by the tenant's `writes_opt_in`    |
| Operator token      | `MCP_AUTH_TOKEN`                   | the deployment                                | constant-time comparison                                       | The configured default library, in `TENANCY_MODE=off` only |

An **access token** is the same credential made by the customer instead of by hand (issue #83), for an assistant that cannot complete OAuth: a signed-in person makes one on the dashboard, sees it once, and pastes it as `Authorization: Bearer <token>`. It is a tenant bearer token with an `id`, a label and a last-use time (`0010_access_tokens.sql`), so it takes the same path below, the same gate, daily cap, rate bucket and write opt-in, and no scope: it is not an OAuth grant and carries no `zotero.read`/`zotero.write` split, so the tenant's own `writes_opt_in` is the only write control. It has no expiry and lasts until it is revoked (the row is deleted, so it stops at once), a tenant holds at most five (`ACCESS_TOKEN_LIMIT`, enforced in the statement that inserts), and disconnecting the key deletes them all. The `zmcp_` prefix has no colon, so it can never be read as an OAuth token.

The tenant bearer token is the hand-provisioned pilot credential and is
deliberately unchanged: the isolation suite and `verify:isolation` depend on
its exact refusals. Removing it is M3's work, not this Worker's. The operator
token never names a tenant, and in `TENANCY_MODE=on` it authenticates nothing; production runs `on` and no longer holds the secret.

## Which credential answers

The split is by bearer shape at the canonical resource origin, because both
credentials arrive as `Authorization: Bearer` and neither may be sent to the
other validator first:

1. **No bearer**, or a bearer matching
   `<numeric account id>:<grant id>:<secret>` → the resource server. It publishes
   the `401` challenge, asks `AUTH.validateToken(env.MCP_RESOURCE, token)`, and
   refuses a result whose audience is not this resource.
2. **Any other bearer** → the existing tenant-token path. It is hashed and
   looked up in `tenant_tokens`; `AUTH` is never called, so a pilot token keeps
   working even when the authorization server is unreachable.

A string cannot satisfy both: the issuer's tokens are never stored in this
database, and a tenant token is not in the issuer's KV. If a string could be
both, the OAuth shape wins and a failed validation is a `401` — there is no
fallback from one credential to the other.

Only the canonical origin is served as a resource. A request to another host
keeps the legacy refusal, which is why the protocol tests on `example.com`
still see `401` rather than discovery machinery that host does not serve.

## Scopes, then the tenant

`apps/auth` issues `zotero.read` and `zotero.write`.

- Every read operation (including `initialize` and `tools/list`) needs
  `zotero.read`; the protected-resource metadata advertises it as the baseline
  and the `401` names it.
- Every tool annotated as a write needs `zotero.write`. A valid token without
  it gets `403` and a challenge naming `zotero.write`, so a client can step up.
- The scope is the outer gate only. Underneath it, `continueWithTenant` still
  applies the tenant's own policy: a `read_only` tenant refuses writes, and a
  tenant that never opted in refuses them even when the token carries
  `zotero.write`. Neither check replaces the other, and test 8 in
  `tests/oauth.test.ts` proves which one fired by asserting the opt-in body and
  the absence of a scope challenge.
- An OAuth subject with no tenant row is `401`; the Worker never creates a
  tenant for a sign-in.

## How a client discovers the issuer

Nothing is guessed from the request host. The resource identifier and issuer
are deployment vars (`MCP_RESOURCE`, `AUTH_ISSUER`) and the resource server
publishes them:

```
GET https://zotero-mcp.syn-forge.com/.well-known/oauth-protected-resource/mcp

200 {
  "resource": "https://zotero-mcp.syn-forge.com/mcp",
  "authorization_servers": ["https://auth.syn-forge.com"],
  "scopes_supported": ["zotero.read"],
  "bearer_methods_supported": ["header"]
}
```

The bare path `/.well-known/oauth-protected-resource` is `404`; the suffixed
URL is the only location, as measured in M0. A request without a token gets:

```
401
WWW-Authenticate: Bearer realm="OAuth",
  resource_metadata="https://zotero-mcp.syn-forge.com/.well-known/oauth-protected-resource/mcp",
  scope="zotero.read"
```

The client follows `authorization_servers` to the issuer's RFC 8414 metadata
(`https://auth.syn-forge.com/.well-known/oauth-authorization-server`), registers
through DCR, and completes PKCE S256 sign-in. `apps/auth/docs/README.md` owns
that side.

## Configuration

`apps/mcp/wrangler.jsonc` binds the authorization Worker as `AUTH` and sets the
two vars. This Worker holds no Google credential; `apps/auth` holds no Zotero
key. Locally, `bun run --cwd apps/auth dev` listens on `127.0.0.1:8788` and the
local service registry resolves the `AUTH` binding by Worker name.

## `TENANCY_MODE=off`

The two credentials are not equivalent, and only one of them needs tenancy.

A request with **no** credential still reaches the resource server in every mode, because that is
where the `401` challenge and the protected-resource metadata live; a client that cannot read them
cannot discover the issuer, and a mode switch is no reason to make discovery impossible.

A **presented OAuth bearer** reaches the resource server only when `TENANCY_MODE=on`. An OAuth token
is validated into a tenant principal, so with tenancy off there is no tenant to resolve it into:
routing it there would land on the tenant gate with no keyring loaded and answer `500`. With the
mode off, an OAuth-shaped bearer falls through to the deployment's own credential check and is
refused with the usual `401`, which is a truthful answer — the deployment does not accept that
credential — rather than an error about a keyring the mode never loads.

The hand-provisioned tenant token and the operator token are unaffected by the mode switch in this
respect: they take the legacy path either way, and `AUTH` is never consulted for them. Tests 10, 11
and 13 in `tests/oauth.test.ts` hold all of this at the canonical origin, where production runs.
