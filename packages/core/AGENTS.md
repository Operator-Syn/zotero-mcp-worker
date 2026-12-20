# packages/core — the shared layer

Request-time logic both Workers need. `apps/mcp` and `apps/auth` call it, because a Worker resolves reach and decrypts credentials per request and cannot import from another app. `apps/dashboard` does not import it: it binds no database or keyring and calls the Workers over HTTPS.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what this package enforces.

## What it owns

- `src/crypto.ts` — AES-256-GCM encrypt/decrypt of a Zotero key at rest.
- `src/tenants.ts` — the D1 repository for accounts, tenants, credentials and daily usage.
- `src/accounts.ts` — the sign-in upsert: one account per `(issuer, subject)`, email refreshed on each sign-in.
- `src/reach.ts` — selector → library resolution against a key's reachable set.
- `src/dashboard.ts` — the one allow-list of dashboard origins: which `return` URL sign-in may follow and which origin the Connect JSON answers CORS for. Exact strings keyed on the issuer, never a pattern or a wildcard; both Workers call it so the decision cannot drift.
- `src/index.ts` — the package's single export surface; there is no build step and no `dist`.
- `migrations/` — the D1 schema this package owns and applies once.

## What it does not own

- No Worker routing, auth, tool catalogue or deployment config. Those belong to an app.
- No tests of another workspace's behaviour. It owns `tests/`, one file per module, and its own `vitest.config.ts` declaring the D1 binding the schema tests run against — an app's config is not the place to say what this package's schema is. Its docs live in `docs/`.

## Invariants

- **The AAD is the tenant boundary.** `crypto.encryptKey` binds the domain, the tenant id and the key version as AES-GCM additional authenticated data, and `decryptKey` refuses a row whose version is not in the supplied keyring. Never remove the tenant id from the AAD and never fall back to another version; a ciphertext that opens under a different tenant is the data-leak class this package exists to prevent.
- **No `env` reads.** Every function takes what it needs as an argument: `crypto` takes the master keyring, `tenants` takes the D1 binding, `reach` takes the caller's `access` and group membership. A module here that reads configuration directly cannot be unit-tested and cannot be called by two Workers with different bindings. `accounts` follows the same rule: the D1 binding is its constructor argument.
- **Prepared statements only.** Every SQL statement is a constant with `?` placeholders and values arrive only through `bind()`. `SQL` is exported so the injection test reads the exact strings the module sends.
- **Migrations are append-only once applied remotely.** `0001_tenants.sql` is history from the first remote apply; a schema change is a new numbered file, never an edit to an applied one. Until a real database exists, the placeholder `database_id` means local miniflare only — no test, verification script or migration command targets a remote database.
- **`reach` stays pure.** No `fetch`, no clock, no `env`, no import of the Zotero client: the reachable set is a required argument, so a deployment default has no path into the resolver.

## Commands

`bun run test` (vitest in workerd, ~1s), `bun run typecheck`, `bun run lint` — or the same through the root scripts, which run this package's typecheck and suite before the app's, since the app imports this code.
