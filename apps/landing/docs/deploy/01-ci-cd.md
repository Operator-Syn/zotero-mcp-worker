# Deploying the landing page

The landing Worker is `eisora`, served from `eisora.syn-forge.com`. It is built and published by `.github/workflows/landing.yml`. This page says what that workflow does, what was created for it, and how to check that a deploy landed. The page has never been deployed end to end: every claim below that needs a live Cloudflare account is marked as unchecked.

## What runs, and when

| Event                                                                                                                                             | Jobs              | Can it publish?                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ---------------------------------------- |
| Pull request touching `apps/landing`, `packages/mcp-core/src/tools.ts` (the page's tool list is tested against it), the lockfile or shared config | `check`           | No. The job has no Cloudflare credential |
| Push to `main` touching the same paths                                                                                                            | `check`, `deploy` | Yes, after `check` passes                |
| Manual run (`workflow_dispatch`) from `main`                                                                                                      | `check`, `deploy` | Yes. From any other branch, `check` only |

`check` runs `bun run --cwd apps/landing check` (typecheck, lint, tests) and the build. The repository-wide map, link and conflict-marker checks (`bun run check:map`, `bun run check:links`, `bun run check:markers`) are not in CI, so they run only where someone runs the root `bun run check`: they scan the whole repository, and no repo-wide workflow exists yet. `deploy` runs `bun run --cwd apps/landing deploy`, which is `vite build && wrangler deploy`, then requests the live host until it answers and finds the product name in the page.

The `deploy` job also runs `bun run --cwd apps/landing check:legal` before it publishes. That script fails while a fact the privacy policy and the terms state is one the repository cannot supply: the operator's name, a contact address, or a file expiry that nothing enforces (`unsetFields` in `src/content/legal.ts`). It is not part of `check`, so the pages can merge and be tested while the deploy stays closed, and no unrelated change is turned red by it. While it fails, every push to `main` that touches the landing page fails the `deploy` job on purpose and nothing is published. Fill the operator, then set `FILE_EXPIRY_ENFORCED` to `true` in the commit that records the R2 lifecycle rule on `zotero-mcp-pdfs` was applied.

The workflow pins every action to a full commit SHA, never uses `pull_request_target`, keeps the Cloudflare credentials out of `check`, and deploys only from `main` after `check`. `tests/deploy.test.ts` fails if any of those is undone.

## Setup, and what was done on 2026-12-20

The credentials the `deploy` job needs exist; the pipeline itself has not run. Nothing below is a secret, and the token value is not in the repository.

1. **GitHub environment** `landing-production` exists on `Operator-Syn/zotero-mcp-worker`, with no protection rules. Adding a required reviewer there would turn every deploy into an approval.
2. **Cloudflare token** `github-actions-eisora-landing` (id `6ce630e35b2a708881f092bb84954574`), an account-owned token with `Workers Scripts Write` on the account and `Zone Read` plus `Workers Routes Write` on the `syn-forge.com` zone only (`3b90cde14adcebef888b46a6c1f8f87a`). It has no DNS, R2, KV or other-zone access, and it has no expiry. Cloudflare reports it active.
3. **Two secrets** on the `landing-production` environment, not on the repository: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (`97b3e2bcddc2e99261da9fb3fbf86587`, the only account the Cloudflare connection sees). Only the `deploy` job can read them.
4. **A local copy** in the gitignored `apps/landing/.env.deploy`, for a manual deploy: `set -a; . apps/landing/.env.deploy; set +a; bun run --cwd apps/landing deploy`. It is deliberately not called `.env`: bun loads `.env` on its own and Wrangler loads it into a Worker's local environment, which would hand this token to the landing Worker's dev runtime or to the root `bun run deploy` of the MCP Worker.

A different token, `github-actions-portfolio`, already existed for another project's CI. It was not reused and not rolled.

To rotate: roll the token in the Cloudflare dashboard (Account API tokens), then update the GitHub environment secret and `apps/landing/.env.deploy` together.

Unchecked: whether these permissions are enough to attach a Worker custom domain. The first deploy answers that. If it fails with a permission error, add the one permission the error names to this token and nothing else; the likely candidate is `DNS Write` on the zone.

## The first deploy attaches the hostname

`wrangler.jsonc` declares `eisora.syn-forge.com` as a Worker custom domain. The first deploy is expected to register it and issue the certificate (unchecked: it has not run). Two things to know:

- It cannot attach to a hostname that already has a CNAME record in the zone. The hostname was checked on 2026-12-20 and had no record, but check again if a deploy reports a conflict.
- `wrangler deploy` printing `(custom domain)` proves the attachment, not that the name resolves. On the developer machine the resolver's search domain turns `eisora.syn-forge.com` into `eisora.syn-forge.com.yashindo.syn-forge.com` and answers from a wildcard, so local `dig` and `curl` are worthless. Check with the Cloudflare DNS records API or with a public resolver over HTTPS:

```sh
curl -s 'https://dns.google/resolve?name=eisora.syn-forge.com&type=AAAA'
```

A working Worker custom domain shows as one proxied `AAAA 100::` record. The CI smoke test is the stronger check, because the runner's resolver is clean.

## The workers.dev host

`wrangler.jsonc` leaves `workers_dev` at its default, so `eisora.<account>.workers.dev` also serves the page. That is a second hostname for the same content. Once the custom domain is verified live, turning it off with `"workers_dev": false` is a one-line follow-up, and `tests/deploy.test.ts` allows the key (`workers_dev` carries no binding). It is left on for the first deploy so that a failed custom-domain attach does not leave the page unreachable.

## Rolling back

Redeploy the previous commit: re-run the workflow from the earlier commit's run, or from a checkout of it run `bun run --cwd apps/landing deploy` with the same two variables set. `wrangler rollback` also exists for the Worker version; it is unchecked here.

## Not covered

Anything outside `apps/landing` and the handful of files this workflow watches. The MCP Worker, the authorization server and the dashboard each have their own workflow (`mcp.yml`, `auth.yml`, `dashboard.yml`) and are unaffected by this one.
