# Deploying the landing page

The landing Worker is `eisora`, served from `eisora.syn-forge.com`. It is built and published by `.github/workflows/landing.yml`. This page says what that workflow does, what you must create once before it can work, and how to check that a deploy landed. The page has never been deployed end to end: every claim below that needs a live Cloudflare account is marked as unchecked.

## What runs, and when

| Event                                                               | Jobs              | Can it publish?                          |
| ------------------------------------------------------------------- | ----------------- | ---------------------------------------- |
| Pull request touching `apps/landing`, the lockfile or shared config | `check`           | No. The job has no Cloudflare credential |
| Push to `main` touching the same paths                              | `check`, `deploy` | Yes, after `check` passes                |
| Manual run (`workflow_dispatch`) from `main`                        | `check`, `deploy` | Yes. From any other branch, `check` only |

`check` runs `bun run --cwd apps/landing check` (typecheck, lint, tests), the build, and the repository map and link checks. `deploy` runs `bun run --cwd apps/landing deploy`, which is `vite build && wrangler deploy`, then requests the live host until it answers and finds the product name in the page.

The workflow pins every action to a full commit SHA, never uses `pull_request_target`, keeps the Cloudflare credentials out of `check`, and deploys only from `main` after `check`. `tests/deploy.test.ts` fails if any of those is undone.

## One-time setup

Only the account owner can do these. Nothing here can be created from the repository.

1. **Create a GitHub environment** named `landing-production` in the repository settings. Optionally require a reviewer there, which turns each deploy into an approval.
2. **Create a Cloudflare API token.** In the Cloudflare dashboard, open Account API tokens, choose Create Token, and under Custom pick the _Edit Cloudflare Workers_ template. Scope it to this account and to the `syn-forge.com` zone only, nothing wider. Cloudflare's own guide for this is <https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/>.
3. **Add two secrets to the `landing-production` environment**: `CLOUDFLARE_API_TOKEN` (the token) and `CLOUDFLARE_ACCOUNT_ID` (the account id). They are environment secrets, not repository secrets, so no other job can read them.

Unchecked: whether the _Edit Cloudflare Workers_ template covers creating a Worker custom domain on the zone. The first deploy answers that. If it fails with an authentication or permission error, widen the token by the one permission the error names and nothing else.

## The first deploy attaches the hostname

`wrangler.jsonc` declares `eisora.syn-forge.com` as a Worker custom domain. The first deploy registers it and issues the certificate. Two things to know:

- It cannot attach to a hostname that already has a CNAME record in the zone. The hostname was checked on 2026-12-20 and had no record, but check again if a deploy reports a conflict.
- `wrangler deploy` printing `(custom domain)` proves the attachment, not that the name resolves. On the developer machine the resolver's search domain turns `eisora.syn-forge.com` into `eisora.syn-forge.com.yashindo.syn-forge.com` and answers from a wildcard, so local `dig` and `curl` are worthless. Check with the Cloudflare DNS records API or with a public resolver over HTTPS:

```sh
curl -s 'https://dns.google/resolve?name=eisora.syn-forge.com&type=AAAA'
```

A working Worker custom domain shows as one proxied `AAAA 100::` record. The CI smoke test is the stronger check, because the runner's resolver is clean.

## The workers.dev host

`wrangler.jsonc` leaves `workers_dev` at its default, so `eisora.<account>.workers.dev` also serves the page. That is a second hostname for the same content. Once the custom domain is verified live, turning it off with `"workers_dev": false` is a one-line follow-up, and `tests/deploy.test.ts` already allows it. It is left on for the first deploy so that a failed custom-domain attach does not leave the page unreachable.

## Rolling back

Redeploy the previous commit: re-run the workflow from the earlier commit's run, or from a checkout of it run `bun run --cwd apps/landing deploy` with the same two variables set. `wrangler rollback` also exists for the Worker version; it is unchecked here.

## Not covered

Terms and privacy pages, the interest-list endpoint, and anything on `apps/mcp`. The MCP Worker is deployed by hand today and is unaffected by this workflow.
