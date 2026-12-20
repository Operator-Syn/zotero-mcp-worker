# apps/dashboard — scaffold

This workspace owns nothing yet. It exists so the dashboard's first code lands in the place it will keep, not at the repository root.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what the dashboard enforces.

## What it will own

- Eisora's user-facing app: sign-in and session handling for our users.
- The one Connect page that takes a customer's Zotero key, validates it against `/keys/current`, and stores it encrypted.
- The term and status state machine (`active`, `read_only`, `suspended`) and the prepaid-term record.
- PayPal one-off Orders and the prepaid 3, 6 and 12 month terms.
- Usage display from the daily counters.

## Rules it inherits

- It reads and writes the same D1 database as `apps/mcp` and decrypts with the same keyring, through `@zmcp/core` — never by reimplementing crypto or tenancy in the app.
- It gets its own `wrangler.jsonc`, `worker-configuration.d.ts` and deploy script when its first real code arrives. There is deliberately no deploy config, no placeholder Worker and no fake entry point here today.
- It is not part of any root `check` chain until it has code to check.

A deploy configuration is added with the first real code, not before.
