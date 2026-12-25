# The request path

Every request passes the same gates in this order (`src/server.ts`), and each can end it.

| Step | Check                                                                                          | Refusal                                       |
| ---- | ---------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1    | `Host` is a configured name; `Origin`, if sent, is that host                                   | `403 {"error":"Forbidden"}`                   |
| 2    | `GET /health`                                                                                  | `200 {"ok":true}`, no credential, no detail   |
| 3    | `Authenticator.serve(request)`, if it has one: Google sign-in does, the bearer check does not | its own answer for the routes it owns         |
| 4    | `Authenticator.authenticate(request)`                                                          | `401 {"error":"Unauthorized"}`, one challenge |
| 5    | `POST /mcp`; other methods on it; other paths                                                  | `405` with `Allow: POST`; `404`               |
| 6    | Body read under `MAX_BODY_BYTES`                                                               | `413`                                         |
| 7    | `handleMcpPost` from `@zmcp/mcp-core`                                                          | the core's own answers                        |

## DNS rebinding

The MCP transport spec (Streamable HTTP, "Security Warning", retrieved 2026-12-25 for revision 2026-07-28 and unchanged from 2025-11-25) says a server MUST validate `Origin` and answer 403 when it is present and invalid, SHOULD bind to localhost when run locally, and SHOULD authenticate every connection. A rebinding page reaches the server under its own name, so `Host` is checked as well: it must be loopback, in `ALLOWED_HOSTS` or, with Google sign-in, the host of `PUBLIC_BASE_URL`. `Origin` must be the same host (and port) the request was addressed to, which is the rule `apps/mcp` applies to the hosted Worker. Callers that are not browsers send no `Origin` and pass this step; they still need the token.

## The token (bearer mode)

This is the default, and `MCP_AUTH_MODE=oauth` replaces it: see [02-oauth.md](02-oauth.md) for what the credential is then, and for `both`.

- Sent as `Authorization: Bearer <token>` only. Not in a query string, not in `x-api-key`.
- Compared in constant time by hashing both sides to 32 bytes and comparing the digests with `crypto.timingSafeEqual`: the same hash-first shape as `tokensMatch` in `apps/mcp/src/principal.ts`, so neither length nor prefix can be measured.
- The 401 body is the same for a missing header, a wrong token, another scheme and an unknown path, so it says nothing about what exists.
- The token is not logged. The startup line and the error log carry no secret; a failed request logs the error's class name only.

## The seam for Google sign-in

`src/auth.ts` defines `Authenticator { authenticate(request): Promise<{allowed:true} | {allowed:false, challenge}>; serve?(request): Promise<Response | null> }`. `createHandler` takes one in `deps.authenticator`; `src/index.ts` gives it the bearer check, or, when `MCP_AUTH_MODE` is `oauth` or `both`, the one built by `src/oauth/authenticator.ts`. `authenticate` validates a credential however the implementation likes and returns a `WWW-Authenticate` challenge on refusal (the OAuth one names the protected-resource metadata, which is how a connector learns where to sign in). `serve` answers the routes a caller must reach *before* it has a credential: discovery, registration, the consent page, the return from Google and the token endpoint. It runs after `Host`/`Origin` and `/health` and before `authenticate`; a path it does not own returns `null` and then needs a credential as usual, and a throw is a failure, never "not mine". The decision deliberately carries no user or library: this server serves one key. Nothing in `src/server.ts` knows an OAuth route.

Every answer above carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, the `405` included.

## Body size

`readBounded` checks `Content-Length` first and then counts the bytes that actually arrive, so a missing or understated header cannot stream past the cap; a body over `MAX_BODY_BYTES` is cancelled and answered `413 {"error":"Request body is larger than <n> bytes"}`. This is the only limit that answers: `Bun.serve`'s `maxRequestBodySize` is set to the transport ceiling (`2^32 - 1`), not to `MAX_BODY_BYTES`, because Bun answers a body over its own limit with an empty `413` before the handler runs, which would skip the guard, the token check and that JSON body. The guard and the token are checked before a byte of the body is read, so an unauthenticated or foreign-host upload is refused without being consumed. The idle timeout is 120 s because a tool call can wait on Zotero and on the renderer's 90 s bound.

## Behind a reverse proxy

The proxy must preserve the public `Host` header (`Host: mcp.example.com`), and that name must be in `ALLOWED_HOSTS` (with Google sign-in, `PUBLIC_BASE_URL`'s host is allowed already). `X-Forwarded-Host` and the other `X-Forwarded-*` headers are not trusted and not read: a proxy that rewrites `Host` to its upstream name makes every request `403`, and trusting a forwarded header would let any client claim any host. A browser's `Origin` must then be the public host too.
