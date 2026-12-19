# packages/core — the shared layer

Request-time logic both Workers need. `apps/mcp` calls it today; `apps/dashboard` will call the same functions, because the Worker resolves reach and decrypts credentials per request and cannot import from another app.

## What it owns

- `src/crypto.ts` — AES-256-GCM encrypt/decrypt of a Zotero key at rest.
- `src/tenants.ts` — the D1 repository for accounts, tenants, credentials and daily usage.
- `src/reach.ts` — selector → library resolution against a key's reachable set.
- `src/index.ts` — the package's single export surface; there is no build step and no `dist`.
- `migrations/` — the D1 schema this package owns and applies once.

## What it does not own

- No Worker routing, auth, tool catalogue or deployment config. Those belong to an app.
- No tests of its own. The suite that exercises these modules lives in `apps/mcp/tests`, because that is where the workerd and D1 bindings are configured.

## Invariants

- **The AAD is the tenant boundary.** `crypto.encryptKey` binds the domain, the tenant id and the key version as AES-GCM additional authenticated data, and `decryptKey` refuses a row whose version is not in the supplied keyring. Never remove the tenant id from the AAD and never fall back to another version; a ciphertext that opens under a different tenant is the data-leak class this package exists to prevent.
- **No `env` reads.** Every function takes what it needs as an argument: `crypto` takes the master keyring, `tenants` takes the D1 binding, `reach` takes the caller's `access` and group membership. A module here that reads configuration directly cannot be unit-tested and cannot be called by two Workers with different bindings.
- **Prepared statements only.** Every SQL statement is a constant with `?` placeholders and values arrive only through `bind()`. `SQL` is exported so the injection test reads the exact strings the module sends.
- **Migrations are append-only once applied remotely.** `0001_tenants.sql` is history from the first remote apply; a schema change is a new numbered file, never an edit to an applied one. Until a real database exists, the placeholder `database_id` means local miniflare only — no test, verification script or migration command targets a remote database.
- **`reach` stays pure.** No `fetch`, no clock, no `env`, no import of the Zotero client: the reachable set is a required argument, so a deployment default has no path into the resolver.

## Commands

The package has no scripts of its own. Typechecking happens through `apps/mcp`'s `tsc --noEmit`, which follows the `@zmcp/core` imports; linting is the root `bun run lint`.
