# apps/dashboard — what it is and how to run it

The dashboard is Eisora's user-facing app. Today it is one page, **Connect**, at `https://dash.eisora.syn-forge.com/`: sign in with Google, paste a Zotero API key, see the permissions Zotero reports and the libraries the key reaches, and disconnect. It is a TanStack Start app on a Cloudflare Worker, built on the same stack and look as `apps/landing`. The Worker binds nothing: the page does its work in the visitor's browser, against two APIs it does not own.

## The three states

| State           | How the page knows                 | What it shows                                                                                                     |
| --------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Not signed in   | `GET /connect/state` answers `401` | One sentence and "Sign in with Google", a link to the authorization Worker                                        |
| Signed in, none | `200` with `connected: false`      | A password field for the key, where to create one, "read-only is enough", "stored encrypted", and a submit button |
| Connected       | `200` with `connected: true`       | What Zotero says the key may do, the libraries it reaches, and "Disconnect Zotero key" behind a confirmation      |

A refusal (`400`, `422`) keeps the form and shows the server's message unchanged; a failure that stored nothing (`5xx`) does the same. A `401` at submit or disconnect returns the page to sign-in with the server's message.

## Origins it calls

| Origin                             | Worker      | Used for                                                                                                                      |
| ---------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `https://auth.syn-forge.com`       | `apps/auth` | A navigation to `/connect/signin?return=https://dash.eisora.syn-forge.com/`; the Worker follows `return` only if allow-listed |
| `https://zotero-mcp.syn-forge.com` | `apps/mcp`  | `fetch` of `/connect/state`, `/connect/key` and `/connect/disconnect`, with the session cookie                                |

Both are constants in `src/lib/origins.ts`. Under `vite dev` they become `http://127.0.0.1:8788` and `http://127.0.0.1:8787`, and this page is `http://127.0.0.1:3101`. The Workers answer CORS for that dashboard origin only and refuse every other; the allow-list is `packages/core/src/dashboard.ts`.

The session cookie (`connect_session`) is set by `apps/auth` with `Domain=syn-forge.com` in production, so it reaches the MCP origin from this page. It is `SameSite=Lax`, and the dashboard and MCP hosts are the same site, so it is sent. Locally it has no `Domain`, and cookies ignore ports, so `127.0.0.1:3101`, `:8787` and `:8788` share one jar.

## What it keeps from the key

Nothing. The key is typed into an uncontrolled password field, read once on submit and sent in the body of one `POST`. It is not stored in the browser in any form, not put in a URL and not held in React state after the submit. The server render has no form at all.

## Run it

```bash
bun install                                   # from the repository root, never from here
bun run --cwd apps/auth dev                   # authorization server, :8788 (needs apps/auth/.dev.vars)
bun run dev                                   # MCP Worker, :8787
bun run --cwd apps/dashboard dev              # this page, :3101
```

The MCP Worker's local `AUTH` binding resolves to the running authorization Worker by name. Both Workers decide which dashboard origin to trust from their issuer, so locally set `ISSUER=http://127.0.0.1:8788` in `apps/auth/.dev.vars` (its example does) and `AUTH_ISSUER=http://127.0.0.1:8788` in `apps/mcp/.dev.vars`; a production issuer allows only the production dashboard and a local one only `http://127.0.0.1:3101`. Add `http://127.0.0.1:8788/connect/callback` to the Google OAuth client's redirect URIs (see `apps/auth/AGENTS.md`).

Checks: `bun run --cwd apps/dashboard check` (typecheck, lint, tests), or `bun run check` from the root. The tests are in `tests/`, indexed in `tests/README.md`.

## Deploy

`bun run --cwd apps/dashboard deploy` builds and publishes the Worker `eisora-dashboard`. It is a
production operation, run by hand: no workflow deploys it, and nothing in the tests does.

The public hostname is `https://dash.eisora.syn-forge.com`, and **the Worker carries no custom
domain for it.** The name is nested one level below the `*.syn-forge.com` wildcard, which
Cloudflare's free certificate does not cover, so TLS terminates on the VPS: nginx holds a
Let's Encrypt certificate for that name and proxies to the Worker's `workers.dev` host, with
`proxy_ssl_server_name on` and `X-Forwarded-Host` set. The cost is one hop and one dependency —
the VPS down means the dashboard is down — which is the accepted trade for the name.

Because of that hop, anything server-rendered must build absolute URLs from `X-Forwarded-Host`
when it is present, not from the request's own host, or links and canonical tags will say
`workers.dev`.
