# packages/core — the shared layer

Request-time logic both Workers need. `apps/mcp` and `apps/auth` call it, because a Worker resolves reach and decrypts credentials per request and cannot import from another app. `apps/dashboard` does not import it: it binds no database or keyring and calls the Workers over HTTPS.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`, keep secrets out of the repository — are owned by the root `AGENTS.md`; this file only adds what this package enforces.

## What it owns

- `src/crypto.ts` — AES-256-GCM encrypt/decrypt of a Zotero key at rest.
- `src/tenants.ts` — the D1 repository for accounts, tenants, credentials and daily usage, including the one cap check.
- `src/audit.ts` — the D1 repository for the audit of tenant-level actions and its enumerated vocabulary.
- `src/admissions.ts` — the operator's beta allow-list: prepared statements for `tenant_admissions`, no clock, no `env` (issue #30).
- `src/donations.ts` — the D1 idempotency record for PayPal deliveries and the invoice arithmetic that decides a fully paid grant.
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
- **The daily cap is one atomic statement, and a refusal moves nothing.** `consumeUsage` inserts or increments only while the pool stays at or under `USAGE_DAILY_CAP`, so a refused charge leaves the rows untouched and two concurrent requests cannot both take the last unit. A read is `USAGE_READ_WEIGHT` (1); a render is `USAGE_RENDER_WEIGHT` (20, so 500 renders fit the same 10,000 read-equivalents). **The pool is one budget over two rows**: reads keep the plain `usageDay()` key the table always wrote and renders use the same day with a `:render` suffix, both sharing the table's `(tenant_id, day)` primary key without a migration, but the guard reads the sum of both rows for the day (`day = ?d OR day = ?d || ':render'`, the same predicate `usageToday` uses) plus the incoming weight — a tenant may spend 10,000 read-equivalents in any mix, and the rows exist only so the meter can report the breakdown. The insert branch is guarded too, so a day whose renders filled the pool cannot be joined by its first read. `UsageAllowed.used` is that pool after the charge, which is what makes a refusal coincide with `used === limit`; never a single row's weight. `usageReset` is the only reset instant and is derived from `usageDay()` and the one offset constant, never `now + 24h`. The function takes a tenant id; a caller with no tenant does not call it and is therefore not capped.
- **Pacing is a second, different question and its own atomic statement.** `consumeRate` bounds how fast a tenant spends, in a token bucket at `usage_rate` — one row per tenant, never one row per window, so there is no pruning job and no window boundary to straddle. It refills by the time since the row's own `updated_at` and takes a weight only while the balance covers it, so a refusal moves nothing. Two clamps make clock skew harmless: elapsed is floored at zero, and `updated_at` only moves forward (`MAX`), because a rewound instant would grant the next request a free refill. Call it before `consumeUsage`; spending daily budget on a request that is refused for pace is the starvation the two are separated to prevent. Like every function here it takes the clock as an argument and never reads it.
- **A donation boost is one multiplier, one column and a strict boundary.** `BOOST_MULTIPLIER` is the only place the doubling is written: `effectiveLimits(boostUntil, now)` multiplies `BASE_LIMITS` by it, so the 20,000 and the 240 are derived, never literals — a second literal is a second promise that can disagree with the first. A tenant is boosted only while `now < tenants.boost_until` (migration `0003`, epoch ms, NULL = never); at exactly that instant it is over, and the limits revert without suspending anything. `recordBoost` extends from `MAX(existing, now)` in one statement, so repeat donations accumulate and concurrent ones are not lost. `consumeUsage` takes its cap from the `limits` argument and defaults to the base; `effectiveLimits` is pure and takes the clock, like everything here. `docs/05-boost.md` owns the reasoning.
- **The audit holds tenant-level actions from a closed vocabulary, never library contents.** `audit_events.action` and `.field` are CHECK lists in `0007_audit_events.sql` as rebuilt by `0008_donations.sql`, repeated as `AUDIT_ACTIONS` / `AUDIT_FIELDS` in `src/audit.ts`, and `tests/audit.test.ts` pins the two together. An action outside the vocabulary cannot be stored, so a library read cannot be smuggled in as an event; contents in the audit would be a second copy of the customer's data outside the tenancy gate, escaping retention and disconnect. Widen the vocabulary only with a new migration and the TypeScript list in the same change. `record` takes `at` from the caller and reads no clock.

## Commands

`bun run test` (vitest in workerd, ~1s), `bun run typecheck`, `bun run lint` — or the same through the root scripts, which run this package's typecheck and suite before the app's, since the app imports this code.
