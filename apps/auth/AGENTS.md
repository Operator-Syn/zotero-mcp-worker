# apps/auth — the authorization server

The OAuth 2.1 authorization server for Eisora, on `auth.syn-forge.com`. It signs people in with Google, asks for consent, and issues tokens for the MCP resource at `https://zotero-mcp.syn-forge.com/mcp`. Discovery, dynamic client registration, the token endpoint and revocation come from `@cloudflare/workers-oauth-provider`; the interactive flow is this Worker's.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what this Worker enforces.

## The separation that matters

- **This Worker never uses a Zotero key to read a library.** The Connect surface receives a key only to validate it at `GET /keys/current`, list the account's groups at `GET /users/<id>/groups`, and encrypt it for the MCP Worker. It never calls an item, collection, file or search endpoint, and it never logs the key or puts it in a URL.
- **The MCP Worker never reads Google credentials.** `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` exist only here. The resource server validates a bearer token by asking this Worker over a Service Binding (`validateToken`), not by reading anything Google issued.

A change that reads library data here, or puts a Google secret in `apps/mcp`, undoes the split.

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
- **`OAUTH_KV` is required and is the only grant store.** It holds clients, grants, codes and hashed tokens. Losing or recreating the namespace invalidates every registered client and every grant; a restore must carry it.
- **The accounts schema is `packages/core`'s.** A change to the table is a new append-only migration; this checkout has `0001_tenants.sql`, `0002_tenant_tokens.sql` and `0004_accounts.sql`, and `0003` belongs to another slice and is not here. The accessor is `packages/core/src/accounts.ts`, tested in `packages/core/tests/accounts.test.ts`.
- **The Connect session is not the OAuth grant.** `GET /connect` reads a cookie signed with the `state.ts` primitives under the `connect_session` purpose. It carries the account id and an expiry, nothing else; `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/connect`, thirty minutes. A cookie that fails verification is absent, never an anonymous-but-allowed session. The Google redirect's `state` uses the same purpose and is ten minutes.
- **A key is validated at intake and stored only as ciphertext.** `POST /connect/key` sends it to `GET https://api.zotero.org/keys/current` in an `Authorization` header, records the `access` object Zotero reports, refuses a key without personal-library access, and encrypts the key with `@zmcp/core`'s `encryptKey` under `ZOTERO_KEYRING` with the tenant id as AAD. The key is never logged, echoed, put in a URL, or returned. A `401` or `403` from Zotero is a `422` to the person; a re-connect replaces the row in one D1 batch.
- **Permissions have no column of their own.** The schema cannot store them without a migration this slice may not add, so `GET /connect/state` re-reads `/keys/current` and `/users/<id>/groups` with the decrypted key and reports those live results. No endpoint returns the key, its ciphertext or its IV.
- **Disconnect deletes the credential row.** `tenants.status` has no `revoked` value, and `suspended` belongs to the payment grace ladder, so revocation is the absence of an active credential; the tenant row stays for a reconnect. The MCP gate then refuses reads with its existing `403` no-key body.
- **The Connect refusal shape is the tenant gate's.** Policy refusals are `{"error": "..."}` with a `422`, so a client learns one shape. Upstream failures that stored nothing are `502`; a missing session is `401`.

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

Copy `apps/auth/.dev.vars.example` to `apps/auth/.dev.vars` and fill the Google values and `ZOTERO_KEYRING`. Add `http://127.0.0.1:8788/auth/google/callback` and `http://127.0.0.1:8788/connect/callback` as authorized redirect URIs on that Google OAuth client. The file is gitignored; only the template is tracked.
