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
- **Consent comes before a code.** `completeAuthorization()` runs only after the user approves the page. The page names the client, the redirect host and each requested scope in plain words: "Read your Zotero library", "Make changes to your Zotero library".
- **PKCE is S256 only.** The provider advertises `["S256"]` and refuses `plain`; this Worker does not add a second, weaker path.
- **Registration is DCR; CIMD is off.** `POST /oauth/register` issues a public client (`token_endpoint_auth_method: "none"`). Client ID Metadata Documents stay off because M0 could only show the flag being live, not a real `https` document being resolved end to end. Turn it on only with that proof and the `global_fetch_strictly_public` compatibility flag.
- **The account key is `(auth_issuer, auth_subject)`.** The issuer is stored as Google's canonical `https://accounts.google.com`, the subject is the Google `sub`, and a later sign-in refreshes the email on the same row. The provider's `userId` is the numeric account id, which contains no `:`.
- **`OAUTH_KV` is required and is the only grant store.** It holds clients, grants, codes and hashed tokens. Losing or recreating the namespace invalidates every registered client and every grant; a restore must carry it.
- **The accounts schema is `packages/core`'s.** A change to the table is a new append-only migration; `0001`-`0003` are history. The accessor is `packages/core/src/accounts.ts`, tested in `packages/core/tests/accounts.test.ts`.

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

Copy `apps/auth/.dev.vars.example` to `apps/auth/.dev.vars` and fill the two Google values. Add `http://127.0.0.1:8788/auth/google/callback` as an authorized redirect URI on that Google OAuth client. The file is gitignored; only the template is tracked.
