# The tenant schema, and why it is applied only once

`migrations/0001_tenants.sql` is the whole of the database this service owns: four tables, applied in order, with no `IF NOT EXISTS` anywhere. That last detail is deliberate — a second application of the migration fails loudly instead of quietly reporting success, which is what makes "was the schema applied?" answerable from the database alone.

## The four tables

| Table                | Holds                                                                                                      | Key facts                                                                                                                                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `accounts`           | One row per person who signed in                                                                           | Unique on `(auth_issuer, auth_subject)`, so the same person cannot become two accounts by signing in twice, and two identity providers cannot collide on a subject                                                                                                       |
| `tenants`            | One row per paying customer, the unit every other table points at                                          | Text id, an `account_id` reference, and the status this service acts on                                                                                                                                                                                                  |
| `zotero_credentials` | The customer's Zotero key, encrypted, one per tenant, plus the non-secret `access` summary Zotero reported | `tenant_id` is `UNIQUE` and `ON DELETE CASCADE`: one credential per tenant, and deleting the tenant takes the credential with it rather than leaving an orphan nobody would find again. `permissions` is nullable for rows written before `0005`; it never holds the key |
| `usage_daily`        | The daily weighted counters metering reads and renders                                                     | Primary key `(tenant_id, day)`, so a counter is one row and an increment is an upsert, not a growing log                                                                                                                                                                 |

## Rules this schema is built to enforce

- **A credential cannot outlive its tenant.** The cascade is not tidiness: a row whose tenant is gone is a decryption path nobody is watching.
- **The encrypted key is never the plaintext.** What is stored is the ciphertext, its IV and the key version, all produced by `src/crypto.ts`. The AAD binds the tenant id, so a ciphertext moved to another tenant's row fails to decrypt even though it is a valid row in a valid table.
- **Counting is per tenant per day.** The day is supplied by the caller, never by the database's clock, so the reset boundary is one configured decision instead of something the schema decided in passing.

## Applying it

Locally, the tests read `0001_tenants.sql` as text and execute it against a real D1 database in workerd; `tests/tenants.test.ts` also proves a second application fails. A deployment applies it with `wrangler d1 migrations apply` before the tenant path is switched on.

This is the one production step that no workflow runs, and it needs a clean credential environment:

```bash
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID bunx wrangler d1 migrations apply zotero-mcp-tenants --remote
```

Run it from `apps/mcp` or `apps/auth`, whose `wrangler.jsonc` binds the database and points `migrations_dir` here. The `env -u` prefix matters when the shell has sourced `apps/landing/.env.deploy`: that token has no D1 rights, and wrangler answers `not authorized [7403]` instead of using the login it would otherwise find. Apply a new migration before merging the code that needs it, because the merge deploys the Worker.

## Append-only

Until a real database exists, the placeholder `database_id` in the app's `wrangler.jsonc` means local miniflare only: no test, verification script or migration command targets a remote database. **From the first remote apply, `0001_tenants.sql` is history.** A schema change is a new numbered file, never an edit to one that has been applied — an edited migration and a fresh database disagree forever, and nothing in the code would ever reveal which one a given deployment ran.

## `0009_connect_sessions.sql`: the fallback for the dashboard session

`connect_sessions` and `connect_states` are a durable copy of what `apps/auth` keeps primarily in Workers KV: the browser session (`connect_session:<id>`) and the one-use sign-in state (`connect_state:<id>`). KV refuses operations past its plan's daily limit and is eventually consistent, so the authorization Worker tries KV first and falls back to these rows. Both are keyed by the SHA-256 of the opaque id, so a copy of the database holds no value a browser could present. Times are Unix seconds, the same values the KV record carries, and expired rows are deleted when a new row is written; there is no job. The behaviour is owned by `apps/auth` (see its `AGENTS.md`); this file records only the schema. Like the rest, it is not idempotent, and it is applied to the remote database before the code that uses it is merged.

## `0010_access_tokens.sql`: self-service access tokens

`tenant_tokens` gains `id` (public, random, unique where set), `label` and `last_used_at` (epoch milliseconds). A row with a NULL `id` is a hand-provisioned pilot token and is never listed, counted or revoked by the dashboard; a row with an `id` is an access token a signed-in person made for an assistant that cannot complete OAuth (issue #83). The token is never stored, only its SHA-256. There is no expiry column: a token lasts until it is revoked, and revoking deletes the row. The behaviour is owned by `apps/mcp` (see its `AGENTS.md`); this file records only the schema. Not idempotent, like the rest.

## `0011_donation_invoices.sql`: the invoices this service sent

The sending side's own record, keyed by PayPal's invoice id (`invoice_id`, parsed from the create response's `self` link). A row is written only after PayPal confirms the send, so a crash between the two leaves an invoice the payer received and no row — the safe direction. `tenant_id` names whose boost the webhook will extend and `amount` is the decimal string exactly as sent. `status` starts `pending`; the donate route used to resume a pending row with the same tenant and amount created inside a 15-minute window, a guess that `0020` replaced with an idempotency key. The webhook does not write this table yet: the grant is still recorded in `donation_events`, and a later slice marks a row `paid` from the paid event with its own test. The behaviour is owned by `apps/mcp` (see its `AGENTS.md` and `docs/12-donations.md`); this file records only the schema. Not idempotent, like the rest.

## `0015_file_links.sql`: download links

`file_links` maps the SHA-256 of an opaque `zmcpf_` token to one tenant's one stored object (`object_key`, `filename`) and an `expires_at` in epoch milliseconds, ten minutes after it was made (issue #90). The token is never stored. Expired rows are deleted when a new link is made and, with the rest of the tenant's links, on disconnect; there is no job. `tenant_id` has no foreign key. The behaviour is owned by `apps/mcp` (see its `AGENTS.md`); this file records only the schema.

**This is the one file that is idempotent, and its history is the reason.** It was applied to production as `0011_file_links.sql`, beside `0011_donation_invoices.sql`, so it was renumbered under issue #97 (2026-12-21): the file is now `0015`, its `CREATE TABLE` and both indexes carry `IF NOT EXISTS`, and its `d1_migrations` row was moved. The guards exist so the rename's replay lands on nothing instead of failing the migrate step. A fresh instance still gets the table once, and no other file may take the shortcut — for every other migration a second application must fail loudly.

## `0016_tenant_suspension_note.sql`: what an operator decided

Two nullable columns on `tenants`: `suspended_at` (epoch milliseconds) and `suspended_reason` (one sentence the customer is shown as written). They record a decision, not a workflow: `status` and its CHECK are untouched, and setting the columns does not suspend anyone — `status = 'suspended'` does. The note lives in the row rather than in a log because the page reads it at request time, and a customer's answer must not depend on replaying an audit trail. A suspension with both columns empty is valid; the reader supplies the default sentence. `GET /connect/state` is the only reader (issue #111); see `apps/mcp/docs/11-usage-display.md` for who may see it and why. Not idempotent, like the rest.

## `0013_admissions.sql`: the beta allow-list

`tenant_admissions` is the operator's decision that one tenant may use the product (issue #30): `tenant_id` primary key, `admitted_at` in epoch milliseconds, `admitted_by` as an operator label, and a nullable `note`. An index on `admitted_at DESC` is for the operator reading the list, not for the gate. A tenant without a row signs in and uses nothing; `packages/core/src/admissions.ts` is its repository, and `apps/mcp/src/principal.ts` is the one place that refuses.

It is not a term and not a payment: the donation model replaced prepaid terms, so nothing here expires and there is no grant. `tenant_id` has no foreign key, deliberately — an operator may admit the id a person's first connect will create (`acct_<account id>`) before the `tenants` row exists.

The migration backfills every tenant that already exists at a fixed instant (`1767225600000`, 2026-01-01T00:00:00Z) with `admitted_by = 'backfill'`. That is not tidiness: every tenant that was operating before the gate was in the product, and `acct_1` is the operator's own account. A literal is used rather than `strftime('now')` so SQLite, D1 and a rebuilt test schema all store the same value. The behaviour is owned by `apps/mcp` (see its `AGENTS.md` and `docs/13-admission.md`); this file records only the schema. Not idempotent, like the rest.

## `0018_donation_invoices_currency_and_state.sql`: the invoice row tells the truth

A rebuild of `donation_invoices` in `0017`'s pattern (issues #161, #166), because SQLite cannot alter a CHECK. It adds `currency TEXT NOT NULL DEFAULT 'USD'` and `paid_at INTEGER` (epoch milliseconds, `NULL` until the paid delivery clears it), and widens `status` to `pending`, `paid`, `reversed`, `cancelled`. Every row is copied (a row holding a status outside the new list fails the copy instead of vanishing), rows that were already `paid` keep a `NULL` `paid_at`, and `donation_invoices_tenant` is recreated. No FOREIGN KEY is added, because the old table has none. The behaviour is owned by `apps/mcp` (`docs/12-donations.md`); this file records only the schema. Not idempotent, like the rest, and applied to production by hand before the Worker that writes `currency` is deployed.

## `0019_donation_invoice_expiry.sql`: an unpaid invoice has an end

Adds `expires_at INTEGER` (epoch milliseconds, nullable, no default) to `donation_invoices` with `ALTER TABLE ... ADD COLUMN` (issue #182). It is not a rebuild like `0018`, because nothing needs one: the column is nullable, no CHECK changes (`cancelled` was already in the vocabulary), and SQLite adds it in place, keeping every row, the primary key and `donation_invoices_tenant`. Rows already `pending` are backfilled with `created_at + 86400000`, the same 24 hours `DONATION_INVOICE_TTL_MS` gives a new invoice, so the first sweep closes the attempts abandoned before it; every other row stays `NULL`. A `NULL` never satisfies `expires_at > ?` or `expires_at <= ?`, so no code path acts on a row without an expiry. The behaviour is owned by `apps/mcp` (`docs/12-donations.md`); this file records only the schema. Not idempotent, like the rest (a second application fails with a duplicate column), and applied to production by hand **before** the Worker that inserts `expires_at` is deployed.

## `0020_donation_idempotency_key.sql`: an invoice names its intent

Adds `idempotency_key TEXT` (nullable, no default) to `donation_invoices` with `ALTER TABLE ... ADD COLUMN`, and `CREATE UNIQUE INDEX donation_invoices_tenant_intent ON donation_invoices(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL` (issue #165). The key is unique **per tenant**: two tenants may hold the same key, one tenant may not hold it twice, and that index is what refuses the second of two simultaneous requests for one intent. The index is **partial** because every row written before this has no key and no intent to be unique about; the schema says so instead of relying on SQLite reading NULLs as distinct, and the index stays the size of the keyed rows. Not a rebuild, for the reason `0019` is not one: the column is nullable and no CHECK changes. The behaviour is owned by `apps/mcp` (`docs/12-donations.md`); this file records only the schema. Not idempotent, like the rest, and applied to production by hand **before** the Worker that writes `idempotency_key` is deployed.

## `0022_donation_codes.sql`: a payment with no account on it becomes a code

Adds `donation_codes` (issue #154): `id`, `code_hash TEXT NOT NULL UNIQUE` (the SHA-256 of the canonical code, the only form of it stored), `amount TEXT NOT NULL` (the money string the code is worth), `created_at INTEGER NOT NULL`, `redeemed_at INTEGER` and `redeemed_tenant_id TEXT REFERENCES tenants (id) ON DELETE SET NULL`, both NULL until the code is spent. A CHECK says a tenant may be named only by a spent row (`redeemed_tenant_id IS NULL OR redeemed_at IS NOT NULL`). It is deliberately **not** "both or neither": the reference is `ON DELETE SET NULL`, and a both-or-neither CHECK would turn deleting a tenant that had spent a code into a constraint failure. A spent code with no tenant is still spent, because `redeemed_at` is what the spend tests. The unique hash and `WHERE redeemed_at IS NULL` are the mutex, so a code is spent once without a read-then-write. The behaviour is owned by `apps/mcp` (`docs/12-donations.md`); this file records only the schema. Not idempotent, like the rest, and **additive**: it is applied to production by hand **before** the Worker that writes `donation_codes` is deployed, because a Worker that reads a table nothing created answers every redeem with an error.

## `0023_kofi_donations.sql`: a Ko-fi payment is one row

Adds `kofi_donations` (issue #278): `kofi_transaction_id TEXT PRIMARY KEY` (Ko-fi's id for the payment, the dedupe key), `message_id TEXT NOT NULL`, `type TEXT NOT NULL`, `amount TEXT` and `currency TEXT` (as Ko-fi wrote them), `email TEXT` and `from_name TEXT`, `received_at INTEGER NOT NULL`, `outcome TEXT NOT NULL` and `mail_attempts INTEGER NOT NULL DEFAULT 0`. The CHECK on `outcome` is in `donation_events`' shape: `pending`, `code_sent`, `mail_failed`, `no_email`, or `ignored:<why>`. The primary key is the mutex: the writer inserts with `ON CONFLICT DO NOTHING RETURNING`, so two retries that race cannot both own a payment. `pending` and `mail_failed` are the two outcomes a retry may act on, and `mail_attempts` is what the mail's idempotency key is built from (an `email_log` claim stays spent after a failed send). There is no foreign key: a Ko-fi supporter has no tenant here until they spend the code. The behaviour is owned by `apps/mcp` (`docs/16-kofi.md`); this file records only the schema. Not idempotent, like the rest, and **additive**: it is applied to production by hand **before** the Worker that writes `kofi_donations` is deployed, because a Worker that writes a table nothing created answers every Ko-fi delivery with `500`, and Ko-fi keeps retrying. The Worker also refuses to deploy without `KOFI_WEBHOOK_TOKEN` (`secrets.required`), so set that secret first too.

**This table holds personal data the privacy policy does not describe yet.** `email` is the supporter's address and `from_name` their display name, as Ko-fi delivered them, kept only for a payment that qualifies as a donation (an ignored payment stores neither), and `email` is what the code was mailed to. The privacy page (`apps/landing`) says nothing about Ko-fi, this table or a supporter who is not an account holder, and `apps/landing/tests/legal.test.tsx` lists the table so it fails until someone has read the policy against it. Changing the policy text is the owner's decision; this migration does not.

## Naming, and what happens when two files take the same number

A migration is `NNNN_name.sql`, four digits, `snake_case`, and **the prefix is the applied order**. D1 replays by name, so it sorts these filenames and runs them; nothing in the repository says "run this one first" other than the number. A new migration takes the next free number. Gaps are legal — a number is spent, not borrowed — and filling one later reorders history that has already run somewhere.

Never rename or edit a migration that is applied. Wrangler keys `d1_migrations` on the **name**, so a renamed file reads as pending and is replayed against tables that already exist: the `CREATE TABLE` fails and the migrate step stops. Two files once shared `0011`, because `0011_donation_invoices.sql` and `0011_file_links.sql` were merged from parallel branches that had both picked the next number, and both reached production before anyone noticed. **That is settled (issue #97, 2026-12-21):** `0011_file_links.sql` is now `0015_file_links.sql`.

The rename was a production write, done deliberately rather than mid-merge, and the sequence is the reusable part:

1. Back the metadata up: `SELECT id, name FROM d1_migrations ORDER BY id`.
2. Make the file replay-safe — `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` — because the tool keys `d1_migrations` on the **name** and will treat the renamed file as pending.
3. Apply: `wrangler d1 migrations apply zotero-mcp-tenants --remote`. The replay lands on nothing and the new name is recorded.
4. `DELETE FROM d1_migrations WHERE name = '0011_file_links.sql'`, so the old name does not sit there forever as history that no file answers to.
5. Confirm `migrations list --remote` reports nothing pending and the table is intact.

`bun run check:migrations` (`.agents/skills/onboarding/scripts/check_migrations.mjs`) is what stops the next occurrence: every file must be named `NNNN_name.sql`, **no two may share a prefix — there is no exception list any more** — every migration must be imported by at least one suite's schema builder, and every such import must name a file that exists.

It deliberately does **not** check the order a builder applies them. `apps/mcp/tests/helpers/isolation.ts` runs `0001, 0004, 0002, 0010, 0003, …` on purpose — `accounts` must exist before anything referencing it, and a rebuild must follow the table it rebuilds — and the authorization suite builds only the three tables it needs. A checker that demanded filename order would fail a correct tree, which is worse than the gap it would close.
