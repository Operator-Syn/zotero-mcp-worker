# apps/dashboard — what it is and how to run it

The dashboard is Eisora's user-facing app. Today it is one page, **Connect**, at `https://dash.eisora.syn-forge.com/`: sign in with Google, paste a Zotero API key, see the permissions Zotero reports and the libraries the key reaches, and disconnect. It is a TanStack Start app on a Cloudflare Worker, built on the same stack and look as `apps/landing`. The Worker binds nothing: the page does its work in the visitor's browser, against two APIs it does not own.

## The three states

| State            | How the page knows                 | What it shows                                                                                                               |
| ---------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Not signed in    | `GET /connect/state` answers `401` | One sentence and "Sign in with Google", a link to the authorization Worker                                                  |
| Signed in, none  | `200` with `connected: false`      | A password field for the key, where to create one, "read-only is enough", "stored encrypted", and a submit button           |
| Connected        | `200` with `connected: true`       | What Zotero says the key may do, the libraries it reaches, today's usage, and "Disconnect Zotero key" behind a confirmation |
| Pending deletion | `200` with `pendingDeletion: true` | The deletion date, "Cancel deletion", "Sign out" and the Colophon; every connected control is hidden                        |

A signed-out or signed-in page also carries **Delete account** (`AccountDeletion.tsx`) behind an explicit
confirmation that explains the immediate sign-out of every device and agent, the 7-day purge, what is kept
anonymised and how a Google sign-in during the grace period cancels the deletion. **Cancel deletion** on the pending
notice calls `DELETE /connect/account/deletion` and reloads the normal state. The pending notice and the Delete
account control/Cancel flow carry classes in `src/styles/app.css` for the dashboard's motion idiom, gated by
`prefers-reduced-motion` and the footer `MotionToggle`, with no inline style and no extra three.js scene; the page
without script stays complete (`apps/mcp/docs/18-account-deletion.md`).

When a key is stored and the server can read it, the connected view also shows **today's allowance**: what has been spent, of what limit ("3,140 of 10,000 today"), a progress bar, and a countdown ("resets in 6h 12m", "resets in 40s", then "resets at <time>" once the instant has passed). It asks `GET /connect/usage` every five seconds and when the window regains focus (TanStack Query, `queryKey: ['usage']`), and the countdown is local arithmetic on `resetAt`, one tick a second, with no request. The bar is a native `<progress>` element, which the CSP allows because it needs no inline `style`. The figures are read-equivalents: a call counts as 1 and a page render as 20, which the page says in a sentence. A refusal or a failure is shown in the server's words, or as "the request did not complete"; there is no zero-state guess. Reading the meter charges nothing (`apps/mcp/docs/11-usage-display.md`).

The connected view then ends with "what to do next": the MCP address to give an assistant (`https://zotero-mcp.syn-forge.com/mcp`, in a select-all block), where to add it in Claude and Claude Code, that a Google sign-in follows and must use the same account, and a question that checks the assistant can see the libraries listed above. It opens by saying the key is stored and what an assistant needs, which is true while production runs with tenancy on. It is not shown before a key exists, when signed out, or when the server reports a problem with the key.

Whenever the person is signed in (with a key stored or without), a "Sign out" button sits under the page. It calls `POST /connect/signout`, which ends the session on the server and leaves the stored key alone, then shows the signed-out page with a one-line notice. A failure is shown in the server's words and the person stays signed in. It is a different button from "Disconnect Zotero key", which deletes the key.

A refusal (`400`, `422`) keeps the form and shows the server's message unchanged; a failure that stored nothing (`5xx`) does the same. A `401` at submit or disconnect returns the page to sign-in with the server's message.

## Origins it calls

| Origin                             | Worker      | Used for                                                                                                                             |
| ---------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `https://auth.syn-forge.com`       | `apps/auth` | A navigation to `/connect/signin?return=https://dash.eisora.syn-forge.com/`; the Worker follows `return` only if allow-listed        |
| `https://zotero-mcp.syn-forge.com` | `apps/mcp`  | `fetch` of `/connect/state`, `/connect/usage`, `/connect/key`, `/connect/disconnect` and `/connect/signout`, with the session cookie |

Both are constants in `src/lib/origins.ts`. Under `vite dev` they become `http://127.0.0.1:8788` and `http://127.0.0.1:8787`, and this page is `http://127.0.0.1:3101`. The Workers answer CORS for that dashboard origin only and refuse every other; the allow-list is `packages/core/src/dashboard.ts`.

The session cookie (`connect_session`) is set by `apps/auth` with `Domain=syn-forge.com` in production, so it reaches the MCP origin from this page. It is `SameSite=Lax`, and the dashboard and MCP hosts are the same site, so it is sent. Locally it has no `Domain`, and cookies ignore ports, so `127.0.0.1:3101`, `:8787` and `:8788` share one jar.

## Security headers

Every response the Worker produces carries the headers below; `src/server.ts` wraps Start's own entry and sets them
after the render, so the document, a route's own response, a 404 and an error body all get the same policy.

| Header                      | Value                                 |
| --------------------------- | ------------------------------------- |
| `Content-Security-Policy`   | see below                             |
| `X-Content-Type-Options`    | `nosniff`                             |
| `Referrer-Policy`           | `no-referrer`                         |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` |
| `X-Frame-Options`           | `DENY`                                |

The policy is `default-src 'self'; script-src 'self' 'nonce-…'; style-src 'self' 'sha256-…'; font-src 'self';
img-src 'self' data:; connect-src <auth> <mcp>; form-action 'none'; base-uri 'none'; object-src 'none';
frame-ancestors 'none'` (`src/lib/security.ts`).

- **`connect-src` is derived from `src/lib/origins.ts`, never typed a second time.** `contentSecurityPolicy` builds it
  from the `Origins` value it is given, so the production response names `https://auth.syn-forge.com` and
  `https://zotero-mcp.syn-forge.com` and nothing else, and `vite dev` names `http://127.0.0.1:8788` and
  `http://127.0.0.1:8787`. A copied host list is a policy that disagrees with the code that calls it. There is no `*`
  and no `'self'` in `connect-src`; the cost is that Vite's HMR websocket (`ws://127.0.0.1:3101`) is blocked under
  `vite dev`, so hot updates do not apply while the dev server runs.
- **`script-src` has no `'unsafe-inline'` and no `'unsafe-eval'`.** Start's document contains inline hydration
  scripts, so the Worker entry generates a nonce per request, the router stamps it on the tags it emits, and the same
  nonce goes into the header (`AsyncLocalStorage` carries it from the entry to `getRouter()`). Start also emits
  `<meta property="csp-nonce">` so hydration reads the same value.
- **`style-src` carries one hash, not `'unsafe-inline'`.** The root document has one inline `<style>`: the
  `NO_SCRIPT_CSS` rule that hides the line which would never resolve with script off. `NO_SCRIPT_CSS_HASH` is its
  SHA-256, and `tests/workers/security.test.ts` recomputes the digest from `NO_SCRIPT_CSS`, so changing the rule
  without the hash fails the suite. Nothing renders an inline `style` attribute: a sheet's tilt is a `[--tilt:…]`
  class.
- **HSTS is set by the Worker and still applies.** `dash.eisora.syn-forge.com` is nested below Cloudflare's free
  certificate, so TLS terminates on the VPS's nginx, which proxies to the Worker's `workers.dev` host; the header
  travels through that hop to the browser. A browser that has seen it refuses a plain-HTTP load of the name.
- **Static assets are not Worker responses.** `public/` and the built bundle are served by the assets layer before
  the Worker runs, so they do not carry these headers. Nothing secret is served from there.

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
production operation, and `.github/workflows/dashboard.yml` runs it when a change to this workspace (or to
`packages/core/src/dashboard.ts`, the origin allow-list it must match) reaches `main`, then smoke-tests the live host. Nothing in the tests
deploys it.

The public hostname is `https://dash.eisora.syn-forge.com`, and **the Worker carries no custom
domain for it.** The name is nested one level below the `*.syn-forge.com` wildcard, which
Cloudflare's free certificate does not cover, so TLS terminates on the VPS: nginx holds a
Let's Encrypt certificate for that name and proxies to the Worker's `workers.dev` host, with
`proxy_ssl_server_name on` and `X-Forwarded-Host` set. The cost is one hop and one dependency —
the VPS down means the dashboard is down — which is the accepted trade for the name.

Because of that hop, anything server-rendered must build absolute URLs from `X-Forwarded-Host`
when it is present, not from the request's own host, or links and canonical tags will say
`workers.dev`.
