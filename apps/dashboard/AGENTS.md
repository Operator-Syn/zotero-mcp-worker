<!-- intent-skills:start -->
## Skill Loading

Use the repository’s installed Intent. If it is unavailable, report the missing dependency instead of downloading a replacement.
Before editing files for a substantial task:

- Run `bunx --no-install --package @tanstack/intent intent list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `bunx --no-install --package @tanstack/intent intent load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.
<!-- intent-skills:end -->

# apps/dashboard

Eisora's user-facing app, starting with the Connect page: sign in with Google, paste a Zotero API key, see the libraries it reaches, disconnect. TanStack Start rendered on a Cloudflare Worker, styled with Tailwind v4, on the same stack and the same look as `apps/landing`.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what this workspace enforces.

## Rules it enforces

- **It binds no secret, no database and no service.** `wrangler.jsonc` has no bindings, no `vars` and no `secrets`; `tests/jsdom/workspace.test.ts` fails if a key outside its allow-list appears. It is a page that calls two APIs it does not own, from the visitor's browser, over HTTPS: `apps/auth` (`https://auth.syn-forge.com`, which the page navigates to for Google sign-in) and `apps/mcp` (`https://zotero-mcp.syn-forge.com`, whose five `/connect/*` routes it fetches). Both origins are constants in `src/lib/origins.ts`; `vite dev` swaps in the local Workers.
- **It never sees a Zotero key beyond the POST body it forwards.** The key is read once from an uncontrolled `type="password"` field on submit and sent in the body of one `POST /connect/key`. It is never in `localStorage`, `sessionStorage`, a cookie, a URL, a log or React state that outlives the submit (`tests/jsdom/page.test.tsx` asserts on the storage calls and on every request's query string). The server render contains no form, so a browser that has not run the script cannot submit one (an unhandled form would put the key in the address bar).
- **Nothing imports `@zmcp/core`, and nothing here decrypts or stores anything.** The shared layer talks to D1 and holds the keyring; the Workers it fronts own that. The one test that reads `packages/core/src/dashboard.ts` does so to keep the page's origins in step with the Workers' allow-list.
- **Every response the Worker serves carries a strict CSP, and the pasted key is the reason.** The field holds a live Zotero API key until submit, and this is the origin both Workers trust for CORS, so script injected here is script with a session. `src/lib/security.ts` sets `default-src 'self'`, `script-src 'self'` plus a per-request nonce, `style-src 'self'` plus the one hash, `font-src 'self'`, `img-src 'self' data:`, `connect-src` naming exactly the two API origins **derived from `src/lib/origins.ts`**, `form-action 'none'`, `base-uri 'none'`, `object-src 'none'`, `frame-ancestors 'none'`, plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security: max-age=31536000; includeSubDomains` and `X-Frame-Options: DENY`. `src/server.ts` wraps Start's entry and applies them to every response — document, route response, 404, error — not only the document. Nothing in the page may carry an inline `style` attribute (a sheet's tilt is a `[--tilt:…]` class) or an inline `<style>` except the `NO_SCRIPT_CSS` rule, whose SHA-256 is `NO_SCRIPT_CSS_HASH` and which `tests/workers/security.test.ts` recomputes from the source. Static assets in `public/` and the built bundle are served by the assets layer before the Worker, so this rule covers Worker responses only.

- **The "what to do next" section may not promise what the deployment cannot do, and its opening sentence is the one that goes stale.** `src/components/NextSteps.tsx` is shown only when a key is stored and readable, and tells a person the address to give an assistant, where to add it, what the sign-in is and how to check. Its first sentence says the key is stored and what an assistant needs. That is true because production runs with `TENANCY_MODE` on (issue #59), so a customer's OAuth token resolves to their tenant at `/mcp`; with tenancy off it would be refused and the old "not open yet" sentence would be the true one. Rewrite the sentence in the same change that moves the mode, as `apps/landing/AGENTS.md` does for its own. The address is `mcpEndpoint()` in `src/lib/origins.ts`, passed to the page as a prop, and `tests/jsdom/origins.test.ts` holds it equal to `MCP_RESOURCE` in `apps/mcp/wrangler.jsonc`; the client steps are the ones the clients document (checked 2026-12-20) and are the part most likely to age.
- **The server's words are the page's words.** A refusal (`400`, `422`) or a failure (`5xx`) is shown exactly as the route sent it. The only text written here is for the two cases the server cannot speak in: the request never completed, or the answer was not the shape the route promises. A permission or a library is shown only if the API reported it; there are no mock counts, prices or customers.
- **Every call is `credentials: 'include'` with `Accept: application/json`, and none has a query string** (`src/lib/api.ts`, held by `tests/workers/api.test.ts`). The session cookie is the credential; the Workers answer CORS for this page's origin only (`packages/core/src/dashboard.ts`), so moving the dashboard to another origin means changing that allow-list in the same commit.
- **The look is `apps/landing`'s, copied small and held by a test.** `src/styles/app.css` carries the palette, type, easing and motion scale, the two font families in `public/fonts/` (self-hosted, byte-identical to the landing page's) and the reduced-motion rules. `tests/jsdom/theme.test.ts` compares them with the landing page's and asserts the limits outright (nothing over 560ms, one spring). It carries none of the landing page's three.js, paper-stack scene, demos or sections. Motion is the visitor's: it sits behind `prefers-reduced-motion` and the footer `MotionToggle`, and the page is complete without script (a `<noscript>` explanation and a plain sign-in link).
- **The type rules are not negotiable.** No `any`, explicit or implicit, no suppressions and no loosening of `tsconfig.json`: it extends `tsconfig.base.json` and adds `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns` and `noUncheckedSideEffectImports`. A type error is fixed by narrowing, never by a cast or a suppression. Hydration warnings are fixed, never suppressed.
- `worker-configuration.d.ts` and `src/routeTree.gen.ts` are generated. Regenerate with `bun run cf-typegen` and `bun run build`; never hand-edit either.

## Not here yet

The prepaid-term and status state machine and PayPal checkout are planned for this app (`docs/planning/01-milestones.md`) and have no code. They will need a server-side surface this page does not have; adding one changes the "binds nothing" rule above, so it is a decision for that slice, not a drift.

The usage display exists. `src/components/UsagePanel.tsx` shows what the signed-in person has spent today, of what limit, and a local countdown to the reset, in the connected state only. It **polls** `GET /connect/usage` on the MCP Worker every five seconds (and on window focus) with TanStack Query, the one runtime dependency added for it, because the counter moves only when that person's assistant calls arrive and a push channel would need a Durable Object per visitor (`apps/mcp/docs/11-usage-display.md`). The "binds nothing" rule still holds: this is one more `fetch` from the visitor's browser to an API this app does not own, with the session cookie, on an origin `connect-src` already names; nothing was added to `wrangler.jsonc`, and the page imports nothing from `@zmcp/core`, so the render weight it mentions in a sentence is held to the core constant by a test rather than an import. The meter is a native `<progress>`, so the CSP's no-inline-style rule is untouched, and its `QueryClient` is created per component instance so a server render never shares one between visitors.

## Commands

Run from this directory, or from the root with `bun run --cwd apps/dashboard <script>`. The root `typecheck` and `test` already include this workspace.

| Command          | Purpose                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `bun run dev`    | Local dev server on http://127.0.0.1:3101 (the port and host are fixed: the Workers' CORS allow-list names it)    |
| `bun run build`  | Client and Worker bundles into `dist/`                                                                            |
| `bun run check`  | typecheck, lint and tests for this workspace                                                                      |
| `bun run deploy` | Build and publish to Cloudflare. A production operation, never run from a test; `dashboard.yml` runs it on `main` |
