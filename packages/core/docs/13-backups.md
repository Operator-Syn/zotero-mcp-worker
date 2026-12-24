# 13 — Backups and the restore drill

Until issue #29 nothing backed up the D1 database `zotero-mcp-tenants`, which `apps/mcp` and `apps/auth` share. This page owns what a backup contains, how it is taken, how it is proven restorable and when to use which recovery. The scripts are `scripts/backup-d1.mjs` and `scripts/restore-drill.mjs`; the schedule is `.github/workflows/backup.yml`.

## What a dump contains

`wrangler d1 export` writes SQL: the schema and every row.

- the schema of all tables and indexes;
- `accounts`, including the sign-in email;
- `tenants`, their status and boost state;
- `zotero_credentials`: the AES-GCM `ciphertext`, `iv` and `key_version`, plus the Zotero user id. Never a plaintext key; the schema has nowhere to put one;
- usage counters and audit events;
- `donation_invoices`, `donation_codes` (with `redeemed_at` and `redeemed_tenant_id`) and
  `donation_events`, plus every tenant's `boost_until`;
- `d1_migrations`, the applied migrations.

Treat a dump as personal data: it holds email addresses and encrypted credentials. **It exists in exactly two places: the private R2 bucket, and the ephemeral runner that made it.** The runner deletes it at the end of the job. There is deliberately no GitHub artifact: this repository is public, and an artifact on a public repository is a file any GitHub account can fetch, which would publish a customer's email and their ciphertext to the world. R2 needs a token holding Workers R2 Storage Write; nobody else can read it. If the repository is ever made private, bringing the artifact back is a reasonable way to add a second provider — until then it is a leak, not a backup.

## Donations, disconnects and restores

Money rows outlive the credential they happened to be about, in the database and in a backup.

- **A disconnect deletes no money.** `POST /connect/disconnect` removes the credential, the cached
  copies, the tenant's access tokens and its download links. It leaves `donation_invoices`,
  `donation_events`, `donation_codes` and `tenants.boost_until` untouched; `tests/connect.test.ts` holds
  the three rows the issue names, and `apps/mcp/docs/12-donations.md` owns the statement's side.
- **A restore returns those rows as dumped.** They are copied from the dump like every other row, to
  the state they had at the dump instant: a payment recorded, a code redeemed or a boost granted after
  the dump is not in it, and a row written before it comes back even if the customer disconnected in
  between. (The dump's credential row comes back the same way; the keyring rule below still decides
  whether it can be opened.)
- **A restore never recreates a boost that was never granted.** `tenants.boost_until` is restored from
  the stored value and nothing recomputes it from `donation_invoices` or `donation_events`. A restore
  runs no webhook, no sweep and no grant: a paid invoice whose grant never arrived (the missing-boost
  case `apps/mcp/scripts/reconcile-donations.mjs` reports) still has no boost afterwards, and a tenant
  that never paid still has `boost_until` NULL. Conversely, a boost granted before the dump returns
  exactly as stored.

## What a dump does not contain

- **The `ZOTERO_KEYRING` Worker secret.** The ciphertext is useless without it. Losing the keyring leaves every stored credential unreadable and every customer pasting their Zotero key again. It is not in the dump, and it must not be added to it. **Escrowing it outside the dump is an open operator decision, not a solved problem.** Today no escrow exists beyond the Worker secret itself.
- **The R2 PDF objects.** They are cache copies, re-derivable from Zotero, so they are not backed up.

## Two recoveries, and when each applies

|           | Time Travel                                                                                    | File restore                                                                 |
| --------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Use for   | A mistake made minutes ago: a bad `UPDATE`, a dropped table                                    | Disaster: database gone, or the mistake is older than the Time Travel window |
| Data loss | Seconds                                                                                        | Up to a day (the nightly schedule)                                           |
| Needs     | A bookmark or a timestamp; no file                                                             | A dump                                                                       |
| Command   | `wrangler d1 time-travel info <db>` and `wrangler d1 time-travel restore <db> --bookmark=<id>` | `wrangler d1 execute <empty-db> --remote --file=<dump> -y`                   |

Every backup also records the current Time Travel bookmark beside the dump (`<ts>.bookmark`), so one run captures both. `time-travel info` takes the database as a positional argument and rejects `--remote`. There is no `wrangler d1 import`; `d1 execute --file` is the import path.

## The nightly backup

`.github/workflows/backup.yml` runs at 16:17 UTC (00:17 Asia/Manila) and on demand. It runs `scripts/backup-d1.mjs`, which exports the database, then fails the run unless the dump exists, is at least 2048 bytes, has at least 9 `CREATE TABLE` statements and contains `INSERT INTO d1_migrations`. It writes a `.sha256` (sha256sum format) and the `.bookmark` beside the dump.

One destination:

| Destination                   | Key                                                      | Role          | Retention                           |
| ----------------------------- | -------------------------------------------------------- | ------------- | ----------------------------------- |
| R2 bucket `eisora-d1-backups` | `d1/zotero-mcp-tenants/<ts>.sql`, `.sha256`, `.bookmark` | The only copy | 180 days, by lifecycle rule (below) |

The dump never leaves that bucket and the runner. R2 is a different failure domain from D1 — a dropped table does not take the bucket with it — but both sit in one account, so a second provider is still worth having once it can be a private one.

### The bucket's lifecycle rule

The bucket `eisora-d1-backups` carries the lifecycle rule `expire-old-dumps`: enabled, prefix `d1/`, expire objects after 180 days. It was added on 2026-12-24 and read back with `wrangler r2 bucket lifecycle list eisora-d1-backups`. The rule covers the `d1/` prefix the backup run writes, where each run uploads its three files.

```sh
# Inspect: the rule's name, prefix, action and enabled state.
bunx wrangler r2 bucket lifecycle list eisora-d1-backups

# Re-apply after a change: add the rule with the same number as BACKUP_DAYS.
bunx wrangler r2 bucket lifecycle add eisora-d1-backups expire-old-dumps d1/ --expire-days 180 -y
```

`add` appends a rule; if `expire-old-dumps` is already present, remove it first with `bunx wrangler r2 bucket lifecycle remove eisora-d1-backups --name expire-old-dumps`. `-y` skips the confirmation and Basin Catalog validation prompt. The privacy page states this period from `BACKUP_DAYS` in `apps/landing/src/content/legal.ts`, whose `BACKUP_EXPIRY_ENFORCED` gate holds the deploy closed if the rule is ever removed.

### The Time Travel window

D1 Time Travel keeps its own restore window regardless of the file dumps: 7 days on the Workers Free plan or 30 days on the Workers Paid plan. Observed on 2026-12-24 UTC for `zotero-mcp-tenants`: the account holds no Workers Paid subscription, so the window is the free plan's 7 days, and `wrangler d1 time-travel info zotero-mcp-tenants --timestamp <time>` returned bookmarks back to the database's creation (2026-12-20T08:10Z) and refused every earlier time. The privacy page names both this window and the 180-day backup period (`TIME_TRAVEL_DAYS` and `BACKUP_DAYS` in `apps/landing/src/content/legal.ts`).

The script never writes into the repository: its default output is under the OS temporary directory. `wrangler d1 export` resolves a relative `--output` against wrangler's working directory (`apps/mcp`), not the shell's, which is why the script passes an absolute path.

A manual run: `bun scripts/backup-d1.mjs [--out DIR] [--database NAME] [--no-upload]`, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set.

### The token this job uses

A logged-in `wrangler` on a workstation inherits the person's own rights, so a backup that works by hand says nothing about the token CI uses. `backup.yml` therefore uses a **dedicated** token, `github-actions-eisora-backup` (`4f34ca0e…`, minted 2026-12-20T15:51:37Z), stored as the environment secret `CLOUDFLARE_BACKUP_API_TOKEN` in `mcp-production`:

| Permission                   | Scope   | Why                                 |
| ---------------------------- | ------- | ----------------------------------- |
| **D1 Write**                 | account | the `/d1/database/<id>/export` call |
| **Workers R2 Storage Write** | account | the three `r2 object put` calls     |

Nothing else — no Workers Scripts, no Pages, no zone. The deploy token was deliberately not widened: it is scoped for `wrangler deploy`, and granting it D1 and R2 write would let every workflow that uses it drop a database. When the token is rotated, rotate the Cloudflare token and the GitHub secret together; the workflow comment says the same where the secret is read.

Two things that cost time to learn. The deploy token genuinely cannot export — the first dispatch failed with `Authentication error [code: 10000]`, which is why the script now recognises that string and names the two permissions instead of forwarding the API's text. And R2 write could not be narrowed to the one bucket: the API rejected a bucket-scoped resource name (`com.cloudflare.edge.r2.bucket.<account>_<bucket>` is not a valid resource), so the token holds account-wide R2 write. That is the same breadth the portfolio token already had; narrowing it is worth revisiting if Cloudflare exposes a bucket-level resource scope for this permission.

## The restore drill

`scripts/restore-drill.mjs --dump <path> [--target NAME] [--drop]` is the only accepted proof that a backup restores. It:

1. **Refuses production.** A target named `zotero-mcp-tenants`, or resolving to its database id, exits 2 before anything else.
2. Creates the scratch target (default `eisora-backup-drill`) if it does not exist, then imports the dump into it.
3. Runs one query against production and one against the copy, and compares: per-table counts for `accounts`, `tenants`, `zotero_credentials`, `usage_daily`, `usage_rate`, `audit_events`, `donation_events` and `d1_migrations`; a sha256 fingerprint over the credential rows (`tenant_id|zotero_user_id|ciphertext|iv|key_version|created_at`); and the gate read (account → tenant → active credential count → summed usage weight).
4. Prints a side-by-side table and a markdown block for the evidence file, then exits 0 on `restored copy matches production` or 1 with `MISMATCH` lines.

`--drop` deletes the scratch database afterwards; the default keeps it.

What it cannot prove: opening a credential. The production `tenant_tokens` table has no rows (tenant auth is an OAuth bearer issued through `apps/auth`), so there is no customer token to replay against a copy and the AES-GCM open cannot be exercised from a copied database. Byte-identical `ciphertext`, `iv` and `key_version` is what makes the copy equivalent, given the same keyring.

**A drill that has not run is not a drill.** A backup nobody has restored is a hope. Re-run the drill after any schema migration and on a regular cadence, and record the result.

## First recorded drill (2026-12-20 UTC)

Run by hand before the scripts were written, then codified. Evidence file: [`docs/planning/evidence/m5/29-restore-drill.md`](../../../docs/planning/evidence/m5/29-restore-drill.md).

| Step                                             | Measured                                                                                                                                |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `wrangler d1 export zotero-mcp-tenants --remote` | 15:10:56Z to 15:11:02Z                                                                                                                  |
| Dump size                                        | 5,963 bytes: 9 `CREATE TABLE`, 21 `INSERT`                                                                                              |
| Scratch database                                 | `wrangler d1 create eisora-backup-drill`                                                                                                |
| Import (`d1 execute --file ... -y`)              | 5 s                                                                                                                                     |
| Per-table counts                                 | identical: accounts 1, tenants 1, zotero_credentials 1, usage_daily 1, usage_rate 1, audit_events 0, donation_events 4, d1_migrations 8 |
| Credential-row sha256                            | identical                                                                                                                               |
| Gate read                                        | identical on both databases                                                                                                             |

## Restoring production for real

This is a decision no agent takes alone. An operator decides, and writes down why.

1. Stop the damage first if it is still happening (disable the writer, or note the time of the mistake).
2. Recent mistake: `wrangler d1 time-travel restore zotero-mcp-tenants --bookmark=<id>`, using a captured bookmark or `--timestamp`. Take a fresh bookmark first so the restore itself can be undone.
3. Disaster: fetch the newest verified dump from R2, check it against its `.sha256`, run the drill against a scratch database first, then import into an empty production-named database.
4. After any restore, check `wrangler d1 migrations list zotero-mcp-tenants --remote` before the Workers are trusted: the migrations table must list exactly what the code expects.
5. Confirm `ZOTERO_KEYRING` is the keyring the ciphertext was written under.
