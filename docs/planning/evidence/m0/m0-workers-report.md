# M0 re-check: is `@cloudflare/workers-oauth-provider` fit to build Eisora on?

Measured 2026-12-20 on `linux 7.3.9-1-garuda` (x64), loopback only, against
`@cloudflare/workers-oauth-provider@1.5.0` (tarball sha256
`5d52acbb06ec65b2996ed9668e872216a08f728afadb4d9ba18302981d50428c`) run under
`wrangler dev` 4.176.0 in workerd. No Cloudflare account, no deployment, no hostname. Nothing in
this run touched the live Worker, the deployed D1 database, Zotero, or any existing service.

This is the same five questions M0 asked of `node-oidc-provider`, asked of the replacement chosen
on 2026-12-20, plus the one question the README raises: whether the authorization server must be a
separate Worker.

## Verdicts

| Question | Verdict | Evidence |
| --- | --- | --- |
| Discovery names `authorization_endpoint`, `token_endpoint`, and PKCE `S256` | **PASS** | `m0-workers-discovery.json` |
| Client registration: pre-registered, CIMD, or DCR — which is real | **PASS for DCR and pre-registration; CIMD advertised, end-to-end not exercised** | `m0-workers-registration.json` |
| `resource` binds the token and the resource side enforces it | **PASS** | `m0-workers-validation.json`, `m0-workers-token-exchange.json` |
| Token shape: opaque or JWT | **PASS** — opaque, not a JWT | `m0-workers-token-shape.json` |
| Storage (`OAUTH_KV`), cold KV, restart, free-tier limits | **PASS for binding, cold KV and restart; CPU headroom COULD NOT TELL** | `m0-workers-kv-and-restarts.json` |
| Must the authorization server be a separate Worker? | **PASS — convention, not a requirement** | `m0-workers-combined-role.json` |

The load-bearing claim holds: a token minted for one resource is refused by the resource server
for another, over the Service Binding the README describes. Nothing here voids the Workers
choice.

## Deviations from the milestone text, and why

- **No Cloudflare account and no deployment.** The provider ran under `wrangler dev` in workerd
  with Wrangler's local KV emulation. Protocol behaviour is real; KV durability, propagation lag
  and production CPU cost are emulated or unmeasured.
- **Port 10213 (authorization), 10214 (resource), 10215 (combined), 10216/10217 (flag probes).**
  All on `127.0.0.1`. No hostname, no TLS, no outbound traffic. The library accepts `http` for
  loopback issuers and resources explicitly.
- **The login and consent step is auto-approved.** `/authorize` parses the request and calls
  `completeAuthorization()` immediately, because this measures the protocol, not the sign-in UX.
  No Google identity, no consent page rendering.
- **CIMD document resolution was not exercised.** A Client ID Metadata Document must be served
  over `https` from a URL with a path. This run has no TLS origin and sends nothing off the
  machine, so the provider's fetch failed at a closed loopback port. What the flag changes is
  measured; whether a real document registers a client is not.
- **`accessTokenTTL: 60`** — the library's minimum — so the expiry case could be produced in 65
  seconds. The combined harness used the default 3600.

## How to re-run

`m0-workers-commands.md` has every command, in order, including the tarball hash, the
`bun install`, the two `wrangler dev` processes, the flag variants, and the restart/cold-KV
steps. The harness lives outside the repository; the complete source is copied into this
directory so the run is reproducible from the repository alone.

## 1. Discovery

```
GET http://127.0.0.1:10213/.well-known/oauth-authorization-server  -> 200
GET http://127.0.0.1:10213/.well-known/openid-configuration        -> 404 (empty)
```

Only the OAuth 2.0 authorization-server variant is served; the OpenID variant is not. The
milestone asks for one or the other, so this passes. The document, verbatim, is
`m0-workers-discovery.json`; the fields that matter:

```json
{
  "issuer": "http://127.0.0.1:10213",
  "authorization_endpoint": "http://127.0.0.1:10213/authorize",
  "token_endpoint": "http://127.0.0.1:10213/oauth/token",
  "registration_endpoint": "http://127.0.0.1:10213/oauth/register",
  "revocation_endpoint": "http://127.0.0.1:10213/oauth/token",
  "protected_resources": ["http://127.0.0.1:10214/mcp", "http://127.0.0.1:10214/other"],
  "code_challenge_methods_supported": ["S256"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "authorization_response_iss_parameter_supported": true,
  "client_id_metadata_document_supported": false
}
```

`code_challenge_methods_supported` is exactly `["S256"]` — no `plain`. Authorization responses
carry the RFC 9207 `iss` parameter. `protected_resources` lists every resource the server knows,
which is more than a `node-oidc-provider` discovery document says.

The protected-resource side publishes its own metadata, but **only at the path-suffixed URL**:

```
GET http://127.0.0.1:10214/.well-known/oauth-protected-resource      -> 404
GET http://127.0.0.1:10214/.well-known/oauth-protected-resource/mcp  -> 200
{"resource":"http://127.0.0.1:10214/mcp","authorization_servers":["http://127.0.0.1:10213"],
 "scopes_supported":["zotero.read"],"bearer_methods_supported":["header"]}
```

A `401` names that URL and nothing else is needed for discovery:

```
WWW-Authenticate: Bearer realm="OAuth",
  resource_metadata="http://127.0.0.1:10214/.well-known/oauth-protected-resource/mcp",
  scope="zotero.read"
```

## 2. Client registration

All three mechanisms exist in 1.5.0, behind different switches.

| Mechanism | Switch | Measured |
| --- | --- | --- |
| Dynamic client registration (RFC 7591) | `clientRegistrationEndpoint: '/oauth/register'` | `POST` → **201**, public client, no `client_secret` |
| Pre-registered client | `OAuthHelpers.createClient({...})` in application code | created, then a full authorization + token exchange succeeded |
| Client ID Metadata Documents | `clientIdMetadataDocumentEnabled: true` **and** `"compatibility_flags": ["global_fetch_strictly_public"]` **and** a compatibility date ≥ `2024-11-11` | advertised and attempted; document resolution not provable locally |

DCR response for the public client (secrets are only placeholders when present; none were):

```json
{"client_id":"L8AJZiqMXtujuBlh",
 "redirect_uris":["https://client.example.invalid/cb"],
 "client_name":"m0-workers-spike",
 "grant_types":["authorization_code","refresh_token"],
 "response_types":["code"],
 "token_endpoint_auth_method":"none",
 "client_id_issued_at":1797732573}
```

With the switch off, the endpoint is not advertised and not routed:

```
discovery: "registration_endpoint" absent
POST /oauth/register -> 404, empty body
```

CIMD off, an `https` client id is just an unknown client:

```
GET /authorize?client_id=https://client.example.invalid/oauth/client.json&...
-> 400 {"error":"invalid_request","error_description":"Invalid client_id"}
```

CIMD on, the metadata document is advertised and the token endpoint gains a second client
authentication method:

```json
{"client_id_metadata_document_supported": true,
 "token_endpoint_auth_methods_supported": ["client_secret_basic","client_secret_post","none","private_key_jwt"],
 "token_endpoint_auth_signing_alg_values_supported": ["RS256","ES256"]}
```

An authorization request with an `https` client id then triggers the document fetch and fails in
the provider (`CimdFetchError: CIMD fetch failed for https://127.0.0.1:9/oauth/client.json`).
That is the flag being live, not a document being accepted; see the deviation above.

**For our clients.** Claude, ChatGPT and Cursor all need one of the three to work. DCR is proven
end to end here and is the compatibility path; CIMD is the mechanism the MCP 2026-07-28 spec
prefers and is the one ChatGPT advertises. The flag pair is the whole switch, but a real
registration must be proven against a real `https` document before it is quoted as supported.

## 3. Resource binding — the question the milestone turns on

Two resources were registered: `http://127.0.0.1:10214/mcp` (ours) and
`http://127.0.0.1:10214/other` (a second, deliberately different audience). One
authorization-code + PKCE flow minted a token for each. Then the resource Worker's diagnostic
route called the Service Binding exactly as the README describes:

```ts
// resource worker
env.AUTH_SERVER.validateToken(resource, token)
// authorization worker
validateToken(resource, token) { return authorizationServer.validateToken(resource, token, this.env); }
```

| Presented to | Token audience | `validateToken` result |
| --- | --- | --- |
| `…/mcp` | `…/mcp` | `{props, audience: "…/mcp", expiresAt, scope: ["zotero.read"], userId, clientId}` |
| `…/mcp` | `…/other` | `null` |
| `…/other` | `…/other` | `{props, audience: "…/other", …}` |
| `…/mcp` | unknown bearer string | `null` |
| `…/mcp` | valid token with one character appended | `null` |
| `…/mcp` | expired token (60 s TTL, checked at 65 s) | `null` |

The HTTP side turns `null` into a challenge, and a valid token into the handler:

```
GET /mcp  no token          -> 401  WWW-Authenticate: Bearer realm="OAuth", resource_metadata=…, scope="zotero.read"
GET /mcp  right audience    -> 200  {"ok":true,"props":{...},"auth":{"audience":"…/mcp","scope":["zotero.read"],...}}
GET /mcp  other audience    -> 401  WWW-Authenticate: Bearer … error="invalid_token", scope="zotero.read"
GET /mcp  unknown bearer    -> 401  WWW-Authenticate: Bearer … error="invalid_token", scope="zotero.read"
GET /mcp  expired           -> 401  WWW-Authenticate: Bearer … error="invalid_token", scope="zotero.read"
```

`resource` is enforced, not recorded, in two more places:

```json
// a code granted for …/other, redeemed asking for …/mcp
{"status":400,"error":"invalid_target","error_description":"The requested resource does not match the authorization grant"}

// an authorization request naming a resource the server does not know
{"status":302,"location":"…callback?error=invalid_target&error_description=The+resource+parameter+must+name+exactly+one+configured+protected+resource&iss=…"}
```

**Omitted `resource`.** With two registered resources it is a redirect error, not a 500:

```
error=invalid_target&error_description=The+resource+parameter+is+required+when+the+authorization+server+has+multiple+resources
```

With one registered resource it is selected silently (measured in the combined Worker: a request
without `resource` issued a code). The `node-oidc-provider` 500 caveat does not exist here.

## 4. Token shape

The token is **opaque, not a JWT**:

```
length 62, three colon-separated segments of 12 / 16 / 32 characters
prefix  "harness-user:"           (the userId, in clear)
KV key  token:harness-user:<grantId>:<sha256(full token) hex>
raw bearer string present in KV: false
```

No dots, no signature, no `alg`, no claims. The audience lives in the KV token record; that is
why a validator must ask the authorization server rather than decode the token. The userId being
in clear in the bearer string means a userId containing `:` would corrupt it — the library warns
about this for enterprise identity mapping.

**Consequence:** there is no JWKS for these tokens and nothing to verify a signature against.
`OIDC_ISSUER` + JWKS verification is only needed if we accept tokens from another issuer. The
service-binding call (split) or the in-process call (combined) is the only validation path, and
the hand-written JWT verifier planned for M2 is dead weight for this provider.

## 5. Storage, cold KV, restart, limits

**Binding.** `OAUTH_KV`, a KV namespace. Without it the Worker cannot construct its provider —
there is no fallback store. In `wrangler dev` it is local; in production it is a real namespace
that must exist before deploy.

**What goes in it** (full inventory in `m0-workers-kv-and-restarts.json`):

```
client:<clientId>                                  registered client (DCR or createClient)
grant:<userId>:<grantId>                           one authorization grant
token:<userId>:<grantId>:<sha256(token) hex>       one access token record
```

Access tokens, refresh tokens, codes and client secrets are stored only as hashes; `props` are
AES-GCM encrypted under key material wrapped by the token. A sign-in writes about three records
(client once, then grant + token per issuance); a refresh writes a new token record and rewrites
the grant.

**Worker restart, same state.** Minted a token and a refresh token, stopped the authorization
Worker, started it again on the same KV state, refreshed: `200` with a new access token that
`validateToken` accepted. Grants and clients survive a restart because they are in KV, not in
isolate memory.

**Cold KV** (state directory deleted, Worker restarted):

```
GET  /.well-known/oauth-authorization-server  -> 200 (computed, not stored)
KV inventory                                  -> []
POST /oauth/token (refresh)                   -> 401 invalid_client "Client not found"
old access token via validateToken            -> null
GET  /authorize with the old client_id        -> 400 invalid_request "Invalid client_id"
```

So losing or recreating the namespace invalidates every registered client and every grant at
once. A production restore must preserve `OAUTH_KV`; CIMD clients are the only ones that could
recover without re-registering.

**Free-tier limits that bind**, read on 2026-12-20 from
<https://developers.cloudflare.com/kv/platform/limits/> and
<https://developers.cloudflare.com/workers/platform/limits/>:

| Limit | Free | Paid |
| --- | --- | --- |
| KV writes to different keys | 1,000/day | unlimited |
| KV writes to one key | 1/second | 1/second |
| KV reads | 100,000/day | unlimited |
| KV storage | 1 GB/account | unlimited |
| Worker requests | 100,000/day | no limit |
| Worker CPU per request | 10 ms | 5 min (default 30 s) |
| Memory per isolate | 128 MB | 128 MB |

At roughly three writes per sign-in, the free plan caps **new authorizations at a few hundred to
a thousand per day** — that is the first limit we would hit, and paid Workers removes it. CPU was
not measured under load here; each protected request is a few KV operations plus AES-GCM, which
should fit 10 ms, but that is an inference, not a measurement.

## 6. Must the authorization server be a separate Worker?

No. The README's `examples/split-workers` is a convention. A single Worker using `OAuthProvider`
served discovery, DCR, the authorize route, the token endpoint, protected-resource metadata and
the protected resource itself, and completed an end-to-end flow:

```json
{"issuer":"http://127.0.0.1:10215",
 "authorization_endpoint":"http://127.0.0.1:10215/authorize",
 "token_endpoint":"http://127.0.0.1:10215/oauth/token",
 "registration_endpoint":"http://127.0.0.1:10215/oauth/register",
 "protected_resources":["http://127.0.0.1:10215/mcp"],
 "code_challenge_methods_supported":["S256"]}
```

```
POST /oauth/register          -> 201
GET  /authorize               -> 302 with code
POST /oauth/token             -> 200 (expires_in 3600)
GET  /mcp  no token           -> 401 with resource_metadata
GET  /mcp  valid token        -> 200 {"ok":true,"role":"same-worker",...}
```

The trade-off is real: combined means one deployment and no RPC, but the authorization server
shares an origin and a failure domain with the MCP endpoint, and cannot live on `auth.<domain>`.
Split means one extra Worker and a Service Binding, and `validateToken` is never publicly
reachable. **The decision is ours, not the library's** — M2 can keep one workspace.

## Findings that change the M2 plan

- **Delete the JWT/JWKS work.** Tokens are opaque. `packages/core/src/jwt.ts`, `OIDC_ISSUER`,
  a JWKS cache and signature verification are all unnecessary unless we later accept another
  issuer. M2 validates by asking the authorization server.
- **The protected-resource metadata URL is path-suffixed.** The library serves
  `/.well-known/oauth-protected-resource/mcp`, not `/.well-known/oauth-protected-resource`.
  M2 must either adopt the library host or keep its own route and make the `401` point at
  whichever URL it actually serves; the two must agree.
- **The omitted-`resource` 500 caveat is gone.** One resource: selected silently. Several:
  `invalid_target` redirect. Both are diagnosable by the client.
- **DCR hands out a public client.** `token_endpoint_auth_method: none`, no secret, PKCE only.
  The authorize flow must require S256, which is all the server advertises.
- **Cold KV is destructive to registrations.** A restore that does not carry the KV namespace
  signs out every DCR client.
- **Free-plan KV writes are the real cap** on sign-ins, at roughly 300–1,000/day; paid Workers
  is a $5/month answer, not an architectural one.
- **The combined topology exists**, so "add an auth workspace" is a choice, not a constraint.

## Provenance

| File | What it is |
| --- | --- |
| `m0-workers-discovery.json` | the authorization-server discovery document, verbatim bytes |
| `m0-workers-protected-resource-metadata.json` | the resource's RFC 9728 metadata, verbatim |
| `m0-workers-registration.json` | DCR on/off, pre-registered client, CIMD on/off, with the request and response bodies |
| `m0-workers-token-exchange.json` | authorization and token request/response bodies, secrets replaced by placeholders, plus the cross-resource refusal |
| `m0-workers-validation.json` | the six `validateToken` outcomes and five HTTP outcomes |
| `m0-workers-token-shape.json` | token structure, the KV hash match, and why no JWT verifier is needed |
| `m0-workers-kv-and-restarts.json` | KV inventory, restart and cold-KV transcripts, free-tier limits with sources |
| `m0-workers-combined-role.json` | one Worker in both roles: discovery, flow transcript, trade-offs |
| `m0-workers-transcript.jsonl` | every step of the split-role run, as logged by the client |
| `m0-workers-commands.md` | every command needed to reproduce the run |
| `m0-workers-auth-server.ts` | the authorization Worker that produced the run |
| `m0-workers-resource-server.ts` | the resource Worker, including the Service Binding validator |
| `m0-workers-combined-server.ts` | the combined single-Worker harness |
| `m0-workers-nodcr-server.ts`, `m0-workers-cimd-server.ts` | the two flag-probe entries |
| `m0-workers-auth.wrangler.jsonc`, `m0-workers-resource.wrangler.jsonc`, `m0-workers-combined.wrangler.jsonc`, `m0-workers-nodcr.wrangler.jsonc`, `m0-workers-cimd.wrangler.jsonc` | the five Wrangler configurations |
| `m0-workers-client.mjs` | the client that drove registration, authorization, token exchange and validation |
| `m0-workers-combined-client.mjs` | the same for the combined Worker |
| `m0-workers-persist.mjs`, `m0-workers-check-refresh.mjs`, `m0-workers-check-cold.mjs` | the restart and cold-KV checks |

## Recommendation

**Proceed with Workers.** All five M0 questions pass: the provider serves a discovery document
with authorization, token and S256 PKCE, accepts dynamic registration and pre-registered clients,
binds every token to one resource and refuses a token minted for another at both the RPC and HTTP
layers, issues opaque tokens that make the service-binding check the only validation path, and
keeps clients, grants and tokens in a KV namespace whose cold loss is the one operational hazard
to design around. Two claims stay unproven and must not be quoted as done: a CIMD document was
never resolved end to end (it needs an `https` origin), and free-plan CPU headroom was not
measured. Neither affects the architecture, and neither is a reason to prefer a VPS provider that
would add a server, Postgres and TLS to prove the same things. The split-versus-combined choice
remains open, and the split shape — the README's, and the one this run used for the binding proof
— is the one to build if the authorization server is to live on its own hostname.
