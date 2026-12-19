# M0 evidence: does `node-oidc-provider` advertise registration and bind tokens to a resource?

Measured 2026-12-19 on `linux 7.3.9-1-garuda` (x64), loopback only, against `oidc-provider@9.16.2`
resolved by bun 1.5.0 on node v26.15.1. Nothing in this run touched the live Worker, the deployed
endpoint, Zotero, or any existing service.

## Verdicts

| Question | Verdict | Evidence |
| --- | --- | --- |
| Discovery names `authorization_endpoint`, `token_endpoint`, `jwks_uri`, a registration mechanism, and PKCE `S256` | **PASS** | `docs/planning/evidence/m0-discovery.json` |
| Dynamic client registration actually issues a client | **PASS** | `docs/planning/evidence/m0-token-claims.json` → `registration` |
| `resource` binds the token: two resources produce two different `aud` values | **PASS** | `docs/planning/evidence/m0-token-claims.json` → `audience_binding`, `tokens` |
| A token minted for another resource is refused by a validating resource server | **PASS** | `docs/planning/evidence/m0-token-claims.json` → `resource_server_checks` |
| `resource` is enforced rather than recorded: a code granted for one resource cannot be redeemed for another | **PASS** | `docs/planning/evidence/m0-token-claims.json` → `resource_is_not_cosmetic` |
| Client ID Metadata Documents work (advertised as `client_id_metadata_document_supported: true`) | **COULD NOT DETERMINE** | advertised only; not exercised. `docs/planning/evidence/m0-discovery.json` |

The architecture's load-bearing claim holds. Nothing in this result voids the milestone.

## Deviations from the milestone text, and why

- **No Docker, no Postgres.** The milestone says "in a composed stack with Postgres, bound to
  loopback only". This host has no Docker and `/home/yashindo/docker-compose/` does not exist here (that
  path is on the VPS). The provider ran as a single loopback process with its default in-memory
  adapter. Persistence is irrelevant to the two questions asked; it is not evidence about the real
  deployment.
- **Port 10211, not 10200.** `127.0.0.1:10200` is already held by an unrelated user service
  (`opencodex ... start --port 10100`, PID 3018). It was left alone.
- **HTTP issuer.** `http://127.0.0.1:10211`. The deployed stack will use `https://auth.yashindo.syn-forge.com`;
  nothing measured here depends on the scheme, but the discovery document's absolute URLs do.
- **Ephemeral dev keys and `devInteractions`.** Both are provider defaults that print warnings. The
  login and consent steps were driven by POSTing the dev interaction forms, not a real identity
  provider. This measures the protocol behaviour only.
- **The runtime warning is real.** `oidc-provider WARNING: Unsupported runtime. Use Node.js v22.x LTS`
  — bun reports node 26. Everything worked, but the deployed container should pin a supported LTS.

## How to re-run

Working directory: `~/.hermes/cache/scratch/m0-identity-spike` (outside the repo; the two scripts and
the raw transcript are copied into this directory as `m0-provider.mjs`, `m0-flow.mjs`,
`m0-transcript.json` so the run is reproducible from the repository alone).

```
mkdir -p ~/.hermes/cache/scratch/m0-identity-spike && cd ~/.hermes/cache/scratch/m0-identity-spike
bun init -y
bun add oidc-provider            # resolved oidc-provider@9.16.2, 40 packages, 2.44s
cp <repo>/docs/planning/evidence/m0-provider.mjs provider.mjs
cp <repo>/docs/planning/evidence/m0-flow.mjs flow.mjs
bun provider.mjs > provider.log 2>&1 &     # prints: listening on http://127.0.0.1:10211
bun flow.mjs > run.log 2>&1                # exit 0, writes discovery.json + claims.json
```

The provider is configured with `features.registration`, `features.resourceIndicators` (custom
`getResourceServerInfo` so the audience is the resource identifier, `accessTokenFormat: 'jwt'`),
`features.clientIdMetadataDocument` (ack `draft-03`, an experimental flag in v9), `pkce.required: () => true`,
and `devInteractions` for the login step.

> Note for the runner: outbound `curl` and `fetch` on this host go through an intercepting proxy that
> answers for loopback too. `flow.mjs` sets `NO_PROXY=127.0.0.1,localhost,::1` itself; `curl` needs it
> in the environment.

## 1. Discovery

```
$ curl -sS http://127.0.0.1:10211/.well-known/openid-configuration -w '%{http_code}\n'
200
```

The document is saved verbatim at `m0-discovery.json`. `/.well-known/oauth-authorization-server` is
also served and, after normalising, is byte-identical to it (`diff` of `jq -S` output: IDENTICAL).

Fields the milestone asks about, quoted from that file:

```json
{
  "authorization_endpoint": "http://127.0.0.1:10211/auth",
  "token_endpoint": "http://127.0.0.1:10211/token",
  "jwks_uri": "http://127.0.0.1:10211/jwks",
  "registration_endpoint": "http://127.0.0.1:10211/reg",
  "client_id_metadata_document_supported": true,
  "code_challenge_methods_supported": ["S256"]
}
```

`registration_endpoint` is present, so registration does not depend on the experimental CIMD flag;
`client_id_metadata_document_supported: true` is additionally present because the experiment was
switched on. `code_challenge_methods_supported` is exactly `["S256"]` — no `plain`.

## 2. Registration

```
POST http://127.0.0.1:10211/reg
{"redirect_uris":["https://client.example.invalid/cb"],"token_endpoint_auth_method":"none",
 "grant_types":["authorization_code"],"response_types":["code"],
 "client_name":"m0-identity-spike","scope":"zotero.read"}

201
```

Response fields present: `application_type`, `grant_types`, `id_token_signed_response_alg`,
`require_auth_time`, `response_types`, `subject_type`, `token_endpoint_auth_method`,
`post_logout_redirect_uris`, `require_pushed_authorization_requests`, `dpop_bound_access_tokens`,
`client_id_issued_at`, `client_id`, `client_name`, `redirect_uris`, `scope`,
`registration_client_uri`, `registration_access_token`. `client_id` for this run:
`PJ4FGDpF8-O3WCVdgCpnIzmx2PPDPAp1xTbaMhzVEuU` (public client, `token_endpoint_auth_method: none`,
so the flow is PKCE-only — no client secret existed to leak).

## 3. Two tokens, two resources

One authorization-code + PKCE flow per resource, `scope=zotero.read`, `resource` sent identically at
the authorization and token endpoints. Verbatim log lines:

```json
{"step":"token","resource":"https://zotero-mcp.syn-forge.com/mcp","status":200,"body_keys":["access_token","expires_in","scope","token_type"],"token_type":"Bearer","expires_in":300,"scope":"zotero.read"}
{"step":"token","resource":"https://example.invalid/mcp","status":200,"body_keys":["access_token","expires_in","scope","token_type"],"token_type":"Bearer","expires_in":300,"scope":"zotero.read"}
```

Decoded claims (full objects in `m0-token-claims.json` → `tokens`; the raw bearer strings are not
recorded):

```
canonical resource   aud = https://zotero-mcp.syn-forge.com/mcp
                     iss = http://127.0.0.1:10211   scope = zotero.read   sub = user-canonical
other resource       aud = https://example.invalid/mcp
                     iss = http://127.0.0.1:10211   scope = zotero.read   sub = user-other
```

`aud` is the resource identifier, not the issuer and not the client id: `audience_binding.distinct`
is `true`. Both tokens are `typ: at+jwt`, RS256, `kid: keystore-CHANGE-ME` (the provider's dev
keystore marker).

## 4. Refusal, proven two ways

**Resource-server check.** Signature verified against the published JWKS with `node:crypto`
(`RSA-SHA256`), then `iss`, `aud` and `exp` checked — the same three checks M2 will run. Verbatim:

```json
{"step":"resource-server-check","label":"canonical token presented to canonical resource","expected_audience":"https://zotero-mcp.syn-forge.com/mcp","token_aud":"https://zotero-mcp.syn-forge.com/mcp","signature_valid":true,"iss_matches":true,"aud_matches":true,"exp_in_future":true,"verdict":"ACCEPT","http_status":200,"www_authenticate":null}
{"step":"resource-server-check","label":"other-resource token presented to canonical resource","expected_audience":"https://zotero-mcp.syn-forge.com/mcp","token_aud":"https://example.invalid/mcp","signature_valid":true,"iss_matches":true,"aud_matches":false,"exp_in_future":true,"verdict":"REJECT","http_status":401,"www_authenticate":"Bearer error=\"invalid_token\", error_description=\"audience mismatch\""}
{"step":"resource-server-check","label":"canonical token presented to other resource","expected_audience":"https://example.invalid/mcp","token_aud":"https://zotero-mcp.syn-forge.com/mcp","signature_valid":true,"iss_matches":true,"aud_matches":false,"exp_in_future":true,"verdict":"REJECT","http_status":401,"www_authenticate":"Bearer error=\"invalid_token\", error_description=\"audience mismatch\""}
{"step":"resource-server-check","label":"other-resource token presented to other resource","expected_audience":"https://example.invalid/mcp","token_aud":"https://example.invalid/mcp","signature_valid":true,"iss_matches":true,"aud_matches":true,"exp_in_future":true,"verdict":"ACCEPT","http_status":200,"www_authenticate":null}
```

This is a stand-in for the Worker, not the Worker: it is the check M2 must implement, run against a
real token from the provider, with the signature genuinely verified.

**Provider-side enforcement.** A code granted for the canonical resource, redeemed with a different
`resource`, is refused before a token exists:

```json
{"step":"cross-resource-redeem","requested_at_authorization":"https://zotero-mcp.syn-forge.com/mcp","requested_at_token":"https://example.invalid/mcp","status":400,"error":"invalid_target","error_description":"resource indicator is missing, or unknown","got_access_token":false}
```

So the `resource` parameter changes the token's audience **and** is checked against the grant.

## 5. Findings that change the M2 design

- **A token request with no `resource` fails as `500 server_error`**, not as a token without an
  audience:

  ```
  {"step":"no-resource-token","status":500,"error":"server_error","error_description":"oops! something went wrong"}
  ```

  Cause: `accessTokenFormat: 'jwt'` requires an audience, and `defaultResource` is only consulted
  when the client's registered metadata carries a `resource`; with neither, the provider has nothing
  to put in `aud`. Consequence: the identity stack must either register a `resource` on every client
  or always send the parameter — and the Worker must still reject a JWT with no `aud`, because a
  misconfigured identity service surfaces here as a 500, not a clean error.
- **`code_challenge_methods_supported` is exactly `["S256"]`.** No `plain` fallback is advertised;
  M2 can require S256 without negotiating.
- **`client_id_metadata_document_supported` is experimental in 9.16.2** (`ack: 'draft-03'`), and is
  advertised independently of `registration_endpoint`. Since dynamic registration works and is a
  stable feature, CIMD is not needed; treating it as optional avoids depending on an experiment.
- **The provider warns on node 26.** Pin node 22 LTS (or a later LTS) in the identity container; the
  warning is emitted before any request is served.

## Provenance

| File | What it is |
| --- | --- |
| `m0-discovery.json` | the discovery document, verbatim |
| `m0-token-claims.json` | both tokens' headers and claims, the discovery field inventory, the binding comparison, the cross-resource refusal, and the four resource-server checks |
| `m0-transcript.json` | every step of both flows, as logged by `m0-flow.mjs` |
| `m0-provider.mjs` | the provider configuration that produced the above |
| `m0-flow.mjs` | the client that registered, authorized, redeemed and validated |
