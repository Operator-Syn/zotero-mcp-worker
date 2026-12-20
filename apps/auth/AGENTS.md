# apps/auth — the authorization server

The OAuth 2.1 authorization server for Eisora, on `auth.syn-forge.com`. It signs people in with Google, asks for consent, and issues tokens for the MCP resource at `https://zotero-mcp.syn-forge.com/mcp`. Discovery, dynamic client registration, the token endpoint and revocation come from `@cloudflare/workers-oauth-provider`; the interactive flow is this Worker's.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what this Worker enforces.

## The separation that matters

- **This Worker never reads a Zotero key.** It has no Zotero binding, no Zotero client and no call to the Zotero API. Its only database work is the `accounts` table, through `@zmcp/core`'s `AccountsRepository`.
- **The MCP Worker never reads Google credentials.** `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` exist only here. The resource server validates a bearer token by asking this Worker over a Service Binding (`validateToken`), not by reading anything Google issued.

A change that puts a Zotero key here, or a Google secret in `apps/mcp`, undoes the split.

## Invariants

- **The issuer is the `ISSUER` var, never a literal in code.** Production is `https://auth.syn-forge.com`; a preview or local worker may name its own origin. The provider advertises it in RFC 8414 metadata, and it is the base of the Google callback URI.
- **`/authorize` is a real sign-in.** It parses the client's request with `parseAuthRequest()`, then redirects to Google with an HMAC-SHA256 `state` that carries the exact authorization request, a random nonce and a ten-minute expiry. The nonce is sent to Google too and must be echoed in the ID token.
- **A callback never degrades to anonymous.** Missing, tampered, expired or purpose-confused state is a `400` before any exchange or database write. There is no code path that completes authorization without a verified state and a verified ID token.
- **The ID token is verified locally.** Signature against Google's JWKS, `iss` in Google's set, `aud` exactly our client id, `exp` in the future, `nonce` equal to this sign-in, and a non-empty `sub` and `email`. A token minted for another client is refused.
- **The Google email is display-only.** It is stored and shown on the consent page, and never keys a lookup, a grant or an authorization decision; the account key is `(auth_issuer, auth_subject)`. `email_verified` is therefore not asserted. The first feature that keys on email — an allowlist, account linking — must assert `email_verified` before it uses the value.
- **Every upstream failure is a refusal.** A malformed signature segment, an unreachable token or JWKS endpoint, and an unreadable response all become `GoogleAuthError`, so the callback answers `400` and writes no account; none of them surfaces as a `500`. The JWKS is fetched on every sign-in with no cache, which is fine at this volume; add a cache only if the extra round trip starts to matter.
- **Consent comes before a code.** `completeAuthorization()` runs only after the user approves the page. The page names the client, the redirect host and each requested scope in plain words: "Read your Zotero library", "Make changes to your Zotero library".
- **PKCE is S256 only.** The provider advertises `["S256"]` and refuses `plain`; this Worker does not add a second, weaker path.
- **Registration is DCR; CIMD is off.** `POST /oauth/register` issues a public client (`token_endpoint_auth_method: "none"`). Client ID Metadata Documents stay off because M0 could only show the flag being live, not a real `https` document being resolved end to end. Turn it on only with that proof and the `global_fetch_strictly_public` compatibility flag.
- **The account key is `(auth_issuer, auth_subject)`.** The issuer is stored as Google's canonical `https://accounts.google.com`, the subject is the Google `sub`, and a later sign-in refreshes the email on the same row. The provider's `userId` is the numeric account id, which contains no `:`.
- **`OAUTH_KV` is required and is the only grant store.** It holds clients, grants, codes and hashed tokens, plus the opaque Connect sessions (`connect_session:<id>`). Losing or recreating the namespace invalidates every registered client, every grant and every open Connect session; a restore must carry it.
- **The accounts schema is `packages/core`'s.** A change to the table is a new append-only migration; this checkout has `0001_tenants.sql`, `0002_tenant_tokens.sql` and `0004_accounts.sql`, and `0003` belongs to another slice and is not here. The accessor is `packages/core/src/accounts.ts`, tested in `packages/core/tests/accounts.test.ts`.
- **The Connect session is not the OAuth grant.** `GET /connect` reads a `connect_session` cookie carrying an opaque random id and nothing else. The account and expiry live in `OAUTH_KV` as `connect_session:<id>` → `{accountId, expiresAt}` for thirty minutes; an unknown, malformed or expired id is absent, never an anonymous-but-allowed session. The cookie is `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, `Max-Age=1800`, with `Domain` unset locally and `syn-forge.com` in production. That difference exists because the key endpoints are on the MCP origin: a host-only cookie would never reach a sibling subdomain in production, while local `127.0.0.1:8787` and `:8788` already share a jar because cookies ignore ports. The Google redirect's `state` uses the `connect_session` signing purpose and is ten minutes; a session id is looked up, never signed.
- **`/connect/signin?return=<url>` follows only an allow-listed dashboard origin, and ignores everything else.** `dashboardReturnUrl()` in `@zmcp/core` accepts an absolute URL whose origin is exactly the production dashboard (`https://dashboard.syn-forge.com`) for a `syn-forge.com` issuer, or the local dashboard (`http://127.0.0.1:3101`) for a `127.0.0.1` issuer. An unlisted, relative, malformed or userinfo-dressed value is dropped and the person lands on `/connect`, never followed: an open redirect behind a real Google sign-in is an account-phishing surface. The accepted URL rides in the signed Connect `state` and is checked against the allow-list again at the callback, so the signature is never what authorizes a redirect.
- **`/connect` answers CORS for the dashboard origin and nobody else.** The origin is echoed (never `*`) with `Access-Control-Allow-Credentials: true` and `Vary: Origin`, `OPTIONS` is answered for it, and any other origin gets no CORS headers. The sign-in and callback routes are navigations and carry none. The same allow-list and the same helpers (`withDashboardCors`, `dashboardPreflight`) serve `apps/mcp`'s Connect routes.
- **`validateConnectSession` is the only account lookup this Worker exposes over RPC.** Given an opaque id it returns `{accountId}` or `null`; it never returns a session record, an email or key material. The MCP Worker calls it over `AUTH` for the three key endpoints. A change that lets the MCP Worker derive an account from the cookie value it already holds, or that puts a Zotero key or keyring in this Worker, undoes the split.

## Accepted risks

- **`state` and the consent `pending` value are replayable, ten-minute bearers that are not bound to the browser.** Both carry the authorization request and are signed with the Google client secret, but neither is one-use and neither is tied to a cookie. A holder of the consent page can POST `pending` again for another code inside the ten minutes, and a sign-in link built by one party can be completed in another browser (login CSRF with open DCR). Each issued code is still bound to the client's PKCE challenge, the consent page names the client and redirect host, and both values are only served behind Google sign-in with `cache-control: no-store`. Accepted for launch while identity is keyed on `(auth_issuer, auth_subject)` and a code is useless without the PKCE verifier. **This must be fixed, not re-documented, if account linking or an email allowlist is added:** make `pending` one-use (a KV marker) and bind both values to the browser.
- **The Connect `state` has the same replay property, with a worse consequence.** A callback that completes in the wrong browser sets that browser's session to the account whose Google sign-in produced the code; a person who then pastes a key would attach it to that account. The state is signed, expiring and purpose-separated, and the callback still requires a verified ID token, but it is not one-use and not bound to a browser cookie. The Connect page must not ship to customers until the state is one-use (a KV marker) and accompanied by a browser-bound nonce cookie.

## Commands

Run from this directory, or through the root scripts that delegate here.

| Command              | Purpose                                                          |
| -------------------- | ---------------------------------------------------------------- |
| `bun run dev`        | Local Worker on http://127.0.0.1:8788                            |
| `bun run test`       | Vitest inside the real Workers runtime (workerd), Google stubbed |
| `bun run lint`       | Biome lint + format check for this workspace                     |
| `bun run typecheck`  | `tsc --noEmit`                                                   |
| `bun run check`      | typecheck + lint + tests                                         |
| `bun run cf-typegen` | Regenerate `worker-configuration.d.ts` after a binding changes   |
| `bun run deploy`     | Publish this Worker to Cloudflare; a production operation        |

## Local setup

Copy `apps/auth/.dev.vars.example` to `apps/auth/.dev.vars` and fill the Google values. Add `http://127.0.0.1:8788/auth/google/callback` and `http://127.0.0.1:8788/connect/callback` as authorized redirect URIs on that Google OAuth client. The file is gitignored; only the template is tracked.
