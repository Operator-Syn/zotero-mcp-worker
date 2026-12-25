# Google sign-in (OAuth): what it is and what it enforces

Optional. The default is still one bearer token (`MCP_AUTH_MODE` unset means `bearer`, and nothing in this page applies). Set `MCP_AUTH_MODE=oauth` and the server becomes an OAuth 2.1 authorization server in front of `/mcp`, so the web connectors in claude.ai and ChatGPT, which cannot send a static token, can sign in with the operator's own Google account. The operator's steps are in [../sign-in/01-connect-claude-and-chatgpt.md](../sign-in/01-connect-claude-and-chatgpt.md); this page is the design and the rules behind it.

**One thing to read twice:** this is still a single-user server. Everyone who signs in reaches the same Zotero library through the same Zotero key, and the allow-list is the only thing that says who. An address on the list is as trusted as the bearer token.

## Modes

| `MCP_AUTH_MODE`    | The static `MCP_AUTH_TOKEN`        | A Google sign-in | Use it for                                                   |
| ------------------ | ---------------------------------- | ---------------- | ------------------------------------------------------------ |
| `bearer` (default) | required, accepted                 | not served       | a local agent, a script; unchanged from before #358          |
| `oauth`            | **not read, not accepted**         | required         | only web connectors; the safest way to put it on the internet |
| `both`             | required, accepted                 | served           | web connectors and a local agent or `curl` on one server     |

The static token does **not** keep working when OAuth is on unless the operator writes `both`. The reason: a static token never expires, is tied to no account and cannot be revoked short of changing the file, so an internet-facing server that does not need one should not accept one. In `oauth` mode a `MCP_AUTH_TOKEN` left in a shared `.env` is ignored, not refused, and the startup line says `static token not accepted`. `both` is one explicit word, and the startup line says `static token accepted`.

## Which library, and why it runs without Cloudflare

The protocol is `@cloudflare/workers-oauth-provider` 1.5.0, pinned: the library `apps/auth` runs and has had review. It gives PKCE, dynamic client registration, single-use authorization codes, hashed tokens with expiry, refresh rotation, audience binding and RFC 9207 issuer identification, which this file would otherwise have to write and have reviewed again.

It needs no Cloudflare account or service. Its storage is a key-value object the host hands it, its crypto is WebCrypto, and its HTTP is `Request` and `Response`. Evaluated for #358 on Bun 1.5.0:

- **It does not load unaided**: its first line imports `WorkerEntrypoint` from `cloudflare:workers`, a module only the Workers runtime has, and Bun cannot resolve it. The library uses that class for one `instanceof` check on handler classes this server never passes.
- **With one stand-in it runs**: `src/oauth/runtime.ts` registers an empty `WorkerEntrypoint` class for that module name (Bun's `plugin()`), before the first import. Nothing in the library is patched or copied. `tests/oauth-runtime.test.ts` shows in fresh processes that the library fails to load without the stand-in and loads with it, so a release that drops the import, or starts to use the class for more, fails a test.
- **Storage is a directory**: `src/oauth/store.ts` is the four calls the library makes (`get`, `put` with an expiry, `delete`, prefix `list`) over one file per key, named by the SHA-256 of the key, written atomically, mode 0600 in a 0700 directory.
- **The boundary is one file**: `tests/boundary.test.ts` lets `src/oauth/runtime.ts`, and nothing else, import or even name the package and the Workers module. Every other `cloudflare:*`, `@cloudflare/*` and `wrangler` stays refused, and the package is the only Cloudflare one `package.json` may declare. There is no Worker, D1, KV, R2, Tunnel or Cloudflare account anywhere in this path.

Evidence it works: the whole suite runs the library through this store, and `tests/live/oauth-live.test.ts` runs it over real sockets with a stand-in Google. See [Verified, and not](#verified-and-not).

## The flow

| Route                                      | Called by | What it does                                                                                       |
| ------------------------------------------ | --------- | -------------------------------------------------------------------------------------------------- |
| `POST /mcp` without a good token           | connector | `401` with `WWW-Authenticate: Bearer realm="OAuth", resource_metadata="<base>/.well-known/oauth-protected-resource/mcp"` |
| `GET /.well-known/oauth-protected-resource/mcp` | connector | Names this server as the resource and itself as the authorization server                      |
| `GET /.well-known/oauth-authorization-server`   | connector | Endpoints; `S256` only; `authorization_response_iss_parameter_supported: true`                |
| `POST /oauth/register`                     | connector | Dynamic client registration, with the limits below                                                 |
| `GET /authorize`                           | browser   | The consent page: who is asking and where the access would go                                      |
| `POST /authorize`                          | browser   | The decision; approval sends the browser to Google                                                 |
| `GET /oauth/google/callback`               | browser   | Google's answer; the allow-list and the pin; then a code for the connector                         |
| `POST /oauth/token`                        | connector | Code exchange and refresh                                                                          |

Every other path is unchanged. The bare `/.well-known/oauth-protected-resource` is deliberately a `404`: the metadata is for the resource `<base>/mcp`, the challenge above names its exact address, and RFC 9728 puts the path after the well-known prefix.

The server publishes only `PUBLIC_BASE_URL`. Every request is handed to the library under that address, whatever name it arrived under, so the metadata, the issuer and the redirects never depend on how the proxy forwards the scheme or the host. `X-Forwarded-*` is never read.

## What is enforced, and where

| Protection                                                          | Where it lives                                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| PKCE `S256`, required of every client, confidential ones too        | the library at the token endpoint; `authenticator.ts` refuses a request without it before the consent page |
| Exact redirect-address matching (loopback apps: any port, RFC 8252) | the library, against what the client registered                            |
| A registration may name only `claude.ai`, `chatgpt.com`, the hosts in `OAUTH_REDIRECT_HOSTS`, or this computer | `registration.ts`; https and the default port only for a named host |
| No key set, key or signed statement a client names (`jwks_uri`, `jwks`, `software_statement`); no client-ID-metadata document | `registration.ts`; CIMD is off, so the server never fetches an address a stranger chose |
| Only the code and refresh flows, `code` responses                   | `registration.ts`                                                           |
| Single-use, short-lived codes; a replayed code withdraws what it issued (RFC 9700) | the library; asserted in `oauth-tokens.test.ts` and the live test |
| Tokens stored as hashes; access tokens last an hour, sign-ins thirty days from the day made; refresh tokens rotate and an older one stops working | the library; `authenticator.ts` sets the times |
| Audience: a token is good for `<PUBLIC_BASE_URL>/mcp` and nothing else; a `resource` for another server is refused (`invalid_target`) | `resources` and `validateToken` in the library |
| Allow-list of exact verified Google addresses, required; empty or missing refuses to start | `config.ts` for the start; `authenticator.ts` for the sign-in |
| The address's Google account (`sub`) is pinned at its first sign-in; a different account with the same address is refused afterwards | `authenticator.ts`, `pin:` keys in the store |
| The allow-list is checked at every code exchange, every refresh and every call to `/mcp`, not only at sign-in, so an address taken off the list (and the server restarted) loses its tokens at once | `authenticator.ts` |
| Google's ID token verified: RS256 only, against Google's published keys; issuer, audience, authorized party, expiry, not-from-the-future, the sign-in's own nonce, a subject, a **verified** email; the code exchanged by this server over TLS with the client secret and a PKCE verifier | `google.ts`; `oauth-google.test.ts` forges a wrong key, `alg: none`, an HMAC with the public key, RS384, a tampered payload, an unknown key id, a wrong nonce and more |
| A consent page before any code is issued                            | `authenticator.ts` and `pages.ts`                                           |
| Consent is CSRF-protected: a one-use handle bound to the browser that was shown the page by a `__Host-` cookie (`Secure; HttpOnly; SameSite=Lax`), a form-only content type, and the same-host `Origin` check that guards every request | the library's consent handle; `decide` in `authenticator.ts`; `guard.ts` |
| Nothing is taken from the consent form but the handle and the choice, so a changed form cannot change where the access goes | `decide` in `authenticator.ts`; asserted in `oauth-authorize.test.ts` |
| Everything a client supplies that is shown is escaped, stripped of direction overrides and zero-width characters, and cut to 80 characters; the page has no script, link or image | `pages.ts` |
| The page cannot be framed or cached: `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, `nosniff`, a CSP of `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'` | `pages.ts` |
| `Host` and `Origin` are checked before any of these routes             | `guard.ts`, first in `createHandler`                                        |
| `PUBLIC_BASE_URL` is https; plain http only for `localhost`, `127.0.0.1` and `[::1]`; no path, user name or query | `config.ts`                              |
| Every sign-in error fails closed: no code, a fixed page, one word in the log (`bad_token`, `exchange_failed`, `account_removed`…) that never carries a token, a code, an address or a message from Google | `authenticator.ts`, `google.ts` |

### The unauthenticated endpoints

Registration, the consent page, the return from Google and the token endpoint all answer callers with no credential, and each writes state or does work. So each has a bound:

- **Body**: 16 KiB, counted as it arrives (`readBounded`), then `413`.
- **Request budgets**: a token bucket per endpoint, in `limits.ts`: registration 10 at once, then one every 30 seconds; the consent page and the decision 30 at once, then one every two seconds; the return from Google the same; code exchange and refresh 60 at once, then two a second. Over budget is `429` with `Retry-After`.
- **Store**: at most 5,000 live entries, 512-byte keys, 64 KiB values; past the cap a new entry is refused (`503`, `Retry-After`) and a replace or delete still works.
- **Registrations**: at most five redirect addresses of 2,048 characters, a name of 200. A registration no sign-in followed is removed after a day; the upkeep also drops expired entries every five minutes. A registration with a sign-in behind it lasts as long as the sign-in does.

The budgets are global, not per caller. This server sits behind a reverse proxy and reads no `X-Forwarded-*` (a caller could write its own), so it cannot tell two callers apart. The price: someone who floods an endpoint can use up its budget and make a real connector wait. They cannot get a code or a token that way, because the budget stops work, not checks.

### What is stored, and what is not

The sign-in state is `OAUTH_STATE_DIR` (default `<STORE_DIR>/oauth`, mode 0700). It holds registered clients, hashes of access and refresh tokens, grants (encrypted by the library, carrying the signed-in address and Google's id), pending consents and Google sign-ins (ten minutes), and the `pin:` entries. It does **not** hold the Zotero key, the bearer token, the Google client secret, a Google token or any library data: those stay in the environment. Losing the directory signs every connector out and forgets every pin; nothing else breaks.

## Limits worth knowing

- **One process.** The library reads then deletes single-use values, which is not atomic, so `authenticator.ts` runs every state-changing call to it one at a time. That holds within one process. Two server processes over one state directory are not supported.
- **The allow-list is read at start.** Change `OAUTH_ALLOWED_EMAILS` and restart.
- **No per-user library.** Signing in proves which person; it does not choose a library. All signed-in accounts share the one Zotero key.
- **Writes follow the switch.** `ZOTERO_WRITE_ENABLED` applies to a connector exactly as to the bearer token, and the consent page says whether writes are on.
- **`Referrer-Policy: same-origin`, not `no-referrer`.** With `no-referrer` a browser sends `Origin: null` with the consent form, which the guard refuses, so a person could never approve.
- **No `form-action` directive.** The approval ends in a redirect to Google, which `form-action 'self'` would block in browsers that apply it to redirects.

## Verified, and not

Run in this repository (all offline, no real credential):

- `bun test` in `apps/selfhost`: the full suite, with hostile cases for each part (forged ID tokens, a replayed code, a changed form, markup in a client name, a foreign `Host`, an oversized body, a full store).
- `tests/live/oauth-live.test.ts`: discovery, registration, consent, a stand-in Google over HTTP, token exchange, refresh and `tools/list` on real sockets, with the refusals that matter most.
- `mcpjam` 7.3.0 as the client against that live stack, with the stand-in Google, over plain loopback and behind a local TLS proxy that preserved `Host` and added `X-Forwarded-*`: `oauth conformance` (protocol versions 2025-11-25 and 2026-07-28) and `oauth login`, then `tools list` (20 tools), `compat` (34 of 34 hosts work) and `protocol conformance` (26 passed, 7 failed). The bearer-token server, measured the same way on the same branch, gives the same 20 tools, 34 of 34 and the same seven failed checks, all of them the deliberate dual-era ones (`modern-result-type-present`, `modern-removed-methods-not-found`, `wire-schema-valid` and the four `modern-missing-…` checks). Behind TLS, `oauth conformance` has no failed step; five steps are skipped, and `oauth_refresh_token_rotation` could not run because the suite replays an authorization code earlier (`oauth_invalid_redirect`), which the server answers by withdrawing that grant. Refresh rotation is covered by the repository's own tests instead.

**Not verified, and this matters:**

- **Not tried from the real Claude or ChatGPT web apps.** There was no public address and no Google client. The steps in the guide come from Anthropic's and OpenAI's current documentation (retrieved 2026-12-25), not from using them.
- **Not tried against real Google.** The ID-token checks are exercised against a stand-in that signs like Google; Google's actual keys, claims and consent screens have not been seen by this code.
- **Not tried in a real browser.** The cookie and redirect handling is exercised by a client that follows the same redirects; browser-specific behaviour (third-party cookie settings, a stricter Chromium on `__Host-` cookies over `http`) has not been seen.
- **Not tried behind nginx, Caddy, Traefik or Apache.** The proxy used was a local TLS one that preserves `Host`; the snippets in the guide are the usual forms, not tested ones.
