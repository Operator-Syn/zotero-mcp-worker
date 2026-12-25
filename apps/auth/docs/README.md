# The authorization server

Eisora's authorization server. It is the only place a person signs in, and the only place Google credentials exist. It issues OAuth 2.1 access tokens for the MCP resource at `https://zotero-mcp.syn-forge.com/mcp`; the MCP Worker accepts those tokens through a Service Binding to `validateToken` and never sees a Google credential.

- Production issuer: `https://auth.syn-forge.com` (the `ISSUER` var)
- Source: `apps/auth/src/index.ts`, `apps/auth/src/connect.ts`, `apps/auth/src/session.ts`
- Tests: `apps/auth/tests/oauth.test.ts` and `apps/auth/tests/connect.test.ts`, in workerd with Google and Zotero stubbed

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
4. The consent page names the client, the redirect host and each scope. `completeAuthorization()` runs only after **Allow**. The page's CSP lets the form go to this Worker and to the client's redirect origin, because the browser checks the redirect after the POST too; the consent value is one-use, so a second click issues no second code.

The page is one inline stylesheet in `src/consent.ts`, drawn from `DESIGN.md`'s tokens: the palette, the serif and pen stacks (neither web font is loaded, since the CSP allows nothing to load, so each falls back to a system face), a square paper sheet on a flat desk with two strips of tape, and Allow (red pen) and Deny (blue pen) as equal-size circled-word buttons with hover, `:focus-visible` (3px dashed blue) and reduced-motion states. The paper grain is an image and the CSP forbids images, so it is left out. A write permission is set apart in words, in red and under a highlighter stroke. `tests/consent.test.ts` holds the escaping, the form contract and that the page loads nothing.
5. The client receives its `code`, its `state`, and the RFC 9207 `iss`.

## Scopes

| Scope            | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| `zotero.read`    | Read your Zotero library                                |
| `zotero.write`   | Make changes to your Zotero library                     |
| `offline_access` | Stay connected after this session ends (refresh tokens) |

The consent page states the first two in exactly those words. A client may request a subset; the server grants what was requested.

## Storage

`OAUTH_KV` holds registered clients, grants, authorization codes and hashed tokens, plus the opaque Connect sessions (`connect_session:<id>`). Losing it invalidates every client and grant; Connect sessions also have a D1 row (below), so they survive it. `DB` is the shared D1 database. The sign-in flow writes `accounts`, keyed by `(auth_issuer, auth_subject)` with the email refreshed on each sign-in. The MCP Worker owns the account's `tenants` row and its encrypted `zotero_credentials` row; this Worker never touches either. Migration `0004_accounts.sql` adds the email and `updated_at`; `0001`-`0003` are append-only history.

## Connect: a customer attaches their own Zotero key

The Connect sign-in is a browser session of its own, not the OAuth grant. A grant authenticates a client; this session authenticates one account. This Worker owns the Google sign-in and the session; the **MCP Worker** owns the three key endpoints, because it is the Worker that holds `ZOTERO_KEYRING`.

| Endpoint                | Worker | Behaviour                                                                                                                                                                                    |
| ----------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /connect`          | `auth` | No live session → `302 /connect/signin`; otherwise the page's session check returns `{"signedIn":true}`. Answers CORS for the dashboard origin only                                          |
| `GET /connect/signin`   | `auth` | Redirects to Google with a ten-minute `state` signed under the `connect_session` purpose. `?return=<url>` rides in that state only if its origin is the dashboard's; otherwise it is ignored |
| `GET /connect/callback` | `auth` | Verifies `state` and the ID token, finds or creates the account, sets the opaque session cookie, redirects to the allow-listed `return` URL or else `/connect`                               |
| `POST /connect/key`     | `mcp`  | Validates `{"key":"..."}`, refuses one without personal-library access, encrypts it and attaches it to the account's tenant                                                                  |
| `GET /connect/state`    | `mcp`  | Reports whether a credential exists, the permissions Zotero reports, and the libraries it can reach                                                                                          |
| `POST /connect/signout` | `mcp`  | Ends the session (`endConnectSession` here) and clears the cookie; keeps the credential; idempotent                                                                                          |

The session cookie is an **opaque random id**, not a signed account value. The account and expiry live in `OAUTH_KV` as `connect_session:<id>` → `{accountId, expiresAt}` and the sign-in time. It slides: each use moves the end out to thirty days from now, never past a year from sign-in (`CONNECT_SESSION_IDLE_SECONDS`, `CONNECT_SESSION_MAX_SECONDS`, issue #76), and a renewal is written at most once a day. KV is the fast path and D1 the fallback (issue #79): each session also has a row in `connect_sessions` keyed by the SHA-256 of the id, a KV read that misses or fails asks D1, and the one-use sign-in state goes to `connect_states` when KV refuses the write. If neither store can answer, sign-in answers `503` with `Retry-After` and the dashboard's session check answers `503`, never `401`. The cookie is `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`, with `Domain` unset locally and `Domain=syn-forge.com` in production. The production domain is required because the key endpoints are on `zotero-mcp.syn-forge.com`, a sibling host; local `127.0.0.1:8788` and `127.0.0.1:8787` already share a cookie jar because cookies ignore ports.

The MCP Worker reads that cookie and calls `validateConnectSession(sessionId)` here over the `AUTH` Service Binding. It returns `{accountId}` or `null`; an unknown, malformed or expired id is `401` there and stores nothing. Neither Worker derives an account from the cookie value itself.

`POST /connect/signout` in `apps/mcp` reads the same cookie and calls `endConnectSession(sessionId)` here, which deletes the D1 row and `connect_session:<id>`; only then does it clear the cookie with matching path and domain, so the id stops naming an account straight away (KV is eventually consistent, so another location can serve the deleted copy for about a minute). No cookie, or a session already gone, is still `200`; if this Worker cannot be reached the answer is `502` and the cookie is kept. The stored Zotero key is not touched.

### Key intake

`POST /connect/key` in `apps/mcp` calls `GET https://api.zotero.org/keys/current` with `Zotero-API-Version: 3` and `Authorization: Bearer <key>`. The key is never in a URL, a log line or a response body.

The current endpoint returns `access`, not `permissions`:

```json
{
  "userID": 12345,
  "username": "Z User",
  "access": {
    "user": { "library": true, "write": false, "files": true, "notes": true },
    "groups": { "all": { "library": true, "write": false } }
  }
}
```

The access object is validated at intake:

- `access.user.library` must be `true`; a key with no personal-library access is refused with `422 {"error":"That key has no access to your personal library."}` before anything is written.
- `write` is recorded but not granted. The tenant is created with `writes_opt_in` `0`, so the MCP gate still refuses writes; the key's own scope cannot widen what the tenant may do.
- Zotero answering `401` or `403` becomes `422 {"error":"Zotero did not accept that key."}`. Other upstream failures are `502` and store nothing.
- The accepted key is encrypted with `@zmcp/core`'s `encryptKey` under `ZOTERO_KEYRING`, with the tenant id as AES-GCM additional authenticated data. A reconnect replaces the row in one D1 batch.

### State and libraries

`GET /connect/state` in `apps/mcp` decrypts the stored key in the isolate and re-reads `GET /keys/current` and `GET /users/<userID>/groups?limit=100`. The group list is the endpoint that lists memberships; a group is reported only when `access.groups[<id>]` or `access.groups.all` grants `library`. The response carries `connected`, `zoteroUserId`, `permissions` and `libraries` (the personal library first, then reachable groups) and never the key, its ciphertext or its IV.

Permissions are not persisted: `zotero_credentials` has no permissions column and this slice may not add a migration, so state reports Zotero's current answer rather than a stale copy. If the key has been revoked at zotero.org, state reports `connected: true` with `permissions: null`, an empty library list and an actionable error.

### Disconnect

`POST /connect/disconnect` in `apps/mcp` deletes the tenant's credential row, ends the session and clears the shared session cookie with matching path and domain. A second call is still `200`. `tenants.status` has no `revoked` value, and `suspended` is only ever set by an operator (the prepaid grace ladder that used to set it went with the donation model), so revocation is the absence of an active credential; the tenant row stays so a reconnect can attach a new key. The MCP gate's existing `403` no-key refusal is what a client sees next. The `connect_session:<id>` record does not outlive the disconnect: `apps/mcp` asks `endConnectSession` for the id in the cookie, so the old cookie value answers `401` on `/connect/state`. If that call fails the disconnect has already happened and still answers `200`, the cookie is cleared and the record expires on its own.

### Account deletion (issue #324)

The MCP Worker owns the Connect routes; this Worker owns the RPCs that keep sessions, OAuth grants and pending
refusals out of its database. `revokeAccountGrants(accountId)` uses the provider API's `listUserGrants(String(accountId),
{ limit, cursor })` (paginated to the end) and `revokeGrant(grant.id, String(accountId))` to revoke every connected
agent's grant and tokens. `endAccountSessions(accountId)` deletes every `connect_sessions` row for the account and
every `connect_session:<id>` KV copy, and sets the durable `account_pending:<accountId>` KV marker. `clearAccountPending`
removes that marker. While the marker is present and D1 is unreachable, `validateConnectSession` treats an ordinary
session as pending.

A session created by a sign-in during the grace period carries `pending = 1`; a session from before the request
carries `0`. `validateConnectSession` checks `deletion_scheduled_for`/`deletion_requested_at` (falling back to the
KV marker when D1 cannot be read) and returns `null` for a `pending = 0` session on a pending account, so a stale
KV or D1 copy cannot keep a pre-request device signed in. A `pending = 1` session still validates for the MCP
pending notice, Cancel deletion and sign-out. The Google `/auth/google/callback` and the consent POST both refuse a
pending account with `access_denied` and the sentence `This account is scheduled for deletion.`; no grant or code is
issued. See `apps/mcp/docs/18-account-deletion.md` for the route and purge contract.

## Run it locally

```bash
bun install                                   # from the repository root
cp apps/auth/.dev.vars.example apps/auth/.dev.vars
# fill GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, and point ISSUER at the local
# origin
bun run --cwd apps/auth dev                   # http://127.0.0.1:8788
```

Add both `http://127.0.0.1:8788/auth/google/callback` and `http://127.0.0.1:8788/connect/callback` to the Google OAuth client's authorized redirect URIs. No Cloudflare account, KV namespace or deployment is needed for the tests: `bun run --cwd apps/auth test` runs in workerd with local KV and D1 and stubs Google. The Zotero key and its keyring are configured on the MCP Worker, not here.
