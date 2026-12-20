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

# apps/landing

The public site: one homepage today, terms and privacy to follow. TanStack Start rendered on a Cloudflare Worker, styled with Tailwind v4, strict TypeScript throughout.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what this workspace enforces.

## Rules it enforces

- **It binds no secret.** A landing page that needs one means the split went wrong. `wrangler.jsonc` has no bindings and no `vars`.
- **Its Cloudflare credentials live in CI, not in the Worker or the repository.** They are secrets on the GitHub environment `landing-production`, readable only by the `deploy` job of `.github/workflows/landing.yml`, which runs on `main` after `check`. `tests/deploy.test.ts` holds that, the pinned action SHAs, and the allow-list of keys `wrangler.jsonc` may declare. The setup and the checks for a deploy are in `docs/deploy/01-ci-cd.md`.
- **It never touches D1 or a Zotero credential.** Nothing here imports `@zmcp/core`; the page copies the Worker's behaviour into `src/lib/` and a test holds the copy honest (below).
- **The type rules are not negotiable.** No `any`, explicit or implicit, and no loosening of `tsconfig.json`: it extends `tsconfig.base.json` and adds `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns` and `noUncheckedSideEffectImports`. A type error is fixed by narrowing, never by a cast or a suppression.
- **Nothing on the page is invented as fact.** No price, customer, date, endpoint or testimonial. Demo data (`src/content/demo.ts`) is disclosed as made up once, in the colophon (`Colophon` in `src/components/Submit.tsx`), in plain words; it is not stamped on each demo. The one call to action is a link, `SIGN_IN_URL` in `src/content/site.ts`, to the dashboard, which owns the Google sign-in; the landing page builds no auth URL and collects no address, and `tests/signin.test.tsx` holds the link to the dashboard origin the Workers trust and fails on any email field or mention of an interest list. Its copy says only what exists today: the service is not open to everyone, and a library connected now is readable by an assistant because production runs with `TENANCY_MODE` on (issue #59). Re-read that sentence, the masthead stamp and the facts list if tenancy goes off again, or when the service opens to everyone.
- **The privacy policy and the terms state only what the code establishes, and open facts close the deploy.** The facts live in `src/content/legal.ts`, and `tests/legal.test.tsx` reads the code behind the ones it can: the table list, the cipher and that the stored key is the encrypted one, the Google scope, both cookie lifetimes, what disconnect deletes. The rest of the prose is pinned only as sentence fragments, so a sentence can still go stale without a test failing: re-read the pages against the code when it changes. A new table, a changed lifetime or a changed delete path fails that test until the page is re-read against it. What the code cannot say (operator, contact, an enforced file expiry) is held by `bun run check:legal`, which the `deploy` job runs and `check` does not. The terms name no price, limit or uptime, and never say Zotero has agreed to anything. The one exception is a donation: its duration (`BOOST_DURATION_DAYS`), that it is voluntary, that it buys no access, and that it is not refundable are stated because the code establishes each of them, and `tests/legal.test.tsx` holds the duration to the constant. No amount, currency or per-period charge is named, because a donation's size is the donor's. No lawyer has reviewed the text.
- **Every page sets its own share card through `pageHead(path, {title, description})` in `src/lib/seo.ts`; the root sets only the shared picture and card type.** TanStack Start renders the tags a route's `head()` declares and invents none, so a route without `pageHead` shares the wrong title and address. The picture is `public/og.png` (1200 × 630), drawn from `scripts/og-image.html`, and `tests/seo.test.ts` holds its size, its absolute URL and that each route names its own path. A new page is not done until it calls `pageHead`; the deploy smoke test checks the live picture.
- **The demos mirror the Worker, and a test says so.** `src/content/tools.ts` must match the tool names in `apps/mcp/src/tools.ts` (`tests/tools.test.ts`). `src/lib/library.ts` follows the resolution order in `packages/core/src/reach.ts`, and `src/lib/safety.ts` follows the permanent-delete `confirm` rule. A change to either upstream rule changes the page's copy in the same commit.
- **Motion respects the reader, and replays.** Scroll reveals, strokes and the hero moment play again each time they re-enter the screen (`src/lib/watchInView.ts`; the rule is in `docs/design/01-returned-draft.md`, Motion). The scale is quick on purpose (nothing over 560ms but the idle loops, one spring) and `tests/motion.test.ts` holds it. Motion is on by default and the footer switch (`MotionToggle`) lets a visitor turn it off, or back on over a system request; their choice always wins (`src/lib/motion.ts`). Every animation sits behind `prefers-reduced-motion` or that switch, and content that animates in is visible when script is off: it starts hidden in CSS and the `<noscript>` block in `src/routes/__root.tsx` lifts that. Nothing mutates `<html>` or `<body>` before hydration, and no hydration warning is suppressed: fix the cause (a server/client difference), never `suppressHydrationWarning`.
- **three.js stays in `src/three/`, and the Worker never carries it.** The page renders on a Worker, and three.js reachable from the server build adds a 1.9 MB chunk to it. Everything outside `src/three/` reaches that folder only through a dynamic import in a file that tests `import.meta.env.SSR`, or `import type`; `tests/threeBoundary.test.ts` holds it. Where the 3D runs and when it is withheld is in `docs/design/01-returned-draft.md`, The paper stack, and decided by `whyNot3d` in `src/lib/stack.ts`. There are two scenes, the homepage's paper stack and the legal pages' contents scroll, whose rollers and seal it draws over real HTML paper (`src/three/contract.ts`, same section of that doc, maths in `src/lib/contract.ts`); `PaperStack` takes the scene's name and both are withheld by the same rule.
- `worker-configuration.d.ts` and `src/routeTree.gen.ts` are generated. Regenerate with `bun run cf-typegen` and `bun run build`; never hand-edit either.

## Commands

Run from this directory, or from the root with `bun run --cwd apps/landing <script>`. The root `typecheck` and `test` already include this workspace.

| Command          | Purpose                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `bun run dev`    | Local dev server on http://127.0.0.1:3100                                                            |
| `bun run build`  | Client and Worker bundles into `dist/`                                                               |
| `bun run check`  | typecheck, lint and tests for this workspace                                                         |
| `bun run deploy` | Build and publish to Cloudflare; CI runs it on `main`. A production operation, never run from a test |

## Direction

`PRODUCT.md` holds who the page is for and the facts still open (endpoint, price, terms and privacy). `docs/design/01-returned-draft.md` holds the visual direction and why. `.impeccable/` is design-tool working state: the surface brief and the sketches the direction was chosen from.
