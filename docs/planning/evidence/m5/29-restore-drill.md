# Issue 29 — the restore drill, as it happened

**Database:** `zotero-mcp-tenants` (`d1e5100e-da30-4d3e-8be9-4cf7efd5b3b3`), the one database behind both Workers.
**Where:** production D1 in APAC, driven from `apps/mcp` on Eidolon.
**Who:** Gil, acting under Yashindo's Cloudflare credentials, 2026-12-20.
**Why recorded:** the milestone asks for a restore that has actually been done, written down with the timestamps. A backup nobody has restored from is a hope.

Everything below is copied from the runs, not reconstructed. All times UTC.

## Run 1 — by hand, before any code existed

The first drill was done with wrangler directly, to find out whether the export was even complete before anything was built around it.

| Step | Command | Time | Result |
| --- | --- | --- | --- |
| export | `wrangler d1 export zotero-mcp-tenants --remote --output backup-<ts>.sql` | 15:10:56 → 15:11:02 | 5,963 bytes, 9 `CREATE TABLE`, 21 `INSERT` |
| create target | `wrangler d1 create eisora-backup-drill` | 15:11:0x | APAC, `e643f37a-40c9-41f4-93f6-54215c6ac96b` |
| restore | `wrangler d1 execute eisora-backup-drill --remote --file=<dump>.sql -y` | 15:11:16 → 15:11:21 | imported clean |
| counts | one query against both databases | 15:11:5x | identical: accounts 1, tenants 1, creds 1, usage_daily 1, usage_rate 1, audit 0, donation_events 4, d1_migrations 8 |
| credential fingerprint | sha256 over `tenant_id\|zotero_user_id\|ciphertext\|iv\|key_version\|created_at` per row | 15:11:5x | identical: `d89dc8d78fd3d5fa32a32b237b7ef869…` |
| gate read | `findAccountByAuth` → tenant → active credential → usage total | 15:12:12 | identical: account 1, tenant `acct_1…`, `active`, `writes_opt_in` 0, 1 active credential, usage 40 |

The dump landed in `apps/mcp/` rather than the shell's directory, because `wrangler d1 export` resolves `--output` against the wrangler working directory. It was moved out before anything could stage it: that file carries a customer's sign-in email and their AES-GCM ciphertext.

## Run 2 — the scripts, which is what the repository now enforces

Run 1 was thrown away and redone through the committed scripts, on a fresh target, because the point of codifying is that the next person does not have to rediscover it.

### Backup

`bun scripts/backup-d1.mjs` at 15:18:46, with the R2 upload on:

| Step | Elapsed |
| --- | --- |
| `d1 export` → `20261220T151846Z.sql` | 5,838 ms |
| verify dump (size, `CREATE TABLE` count, `d1_migrations` present) | 1 ms |
| sha256 sidecar | 1 ms |
| `d1 time-travel info` → bookmark sidecar | 2,032 ms |
| `r2 object put` × 3 (sql, sha256, bookmark) | 2,595 / 2,643 / 2,372 ms |

- dump: **6,074 bytes**, sha256 `74914f828b236a6349d59ab48733c75ca56c6adf0a2c8719572b2d98e1c3ef93`
- Time Travel bookmark: `00000023-00000000-00005147-9b0acee1028f4fb3032fe275dd81e920`
- R2 keys: `eisora-d1-backups/d1/zotero-mcp-tenants/20261220T151846Z.{sql,sha256,bookmark}`

### Restore

`bun scripts/restore-drill.mjs --dump <that dump>`, exit **0**:

| Step | Time |
| --- | --- |
| target created (`eisora-backup-drill`, `31700b60-4558-48ca-849f-b2f5fcc03942`) | 15:19:43.176 |
| imported | 15:19:47.172 |
| verified | 15:19:55.363 |

| check | production | restored copy |
| --- | --- | --- |
| count accounts | 1 | 1 |
| count tenants | 1 | 1 |
| count zotero_credentials | 1 | 1 |
| count usage_daily | 2 | 2 |
| count usage_rate | 1 | 1 |
| count audit_events | 0 | 0 |
| count donation_events | 4 | 4 |
| count d1_migrations | 8 | 8 |
| credential rows | 1 | 1 |
| credential sha256 | `d89dc8d78fd3d5fa32a32b237b7ef869daae9c74ce5cae17918f6c5b8273ba29` | same |
| gate read | `account=1 tenant=acct_1 status=active active_credentials=1 usage_weight=96` | same |

Nine tables, every row, and the exact bytes a decryption would need.

### The R2 copy is really there

The backup was pulled back out of the bucket and hashed against the sidecar written at backup time: `74914f828b236a6349d59ab48733c75ca56c6adf0a2c8719572b2d98e1c3ef93` on both sides, bookmark intact. Storing a backup is not the same as being able to retrieve it, so it was retrieved.

### Cleanup

The drill copy held a customer's encrypted key, so it was not left lying around: the scratch database was deleted at 15:20:02 and the local dump files at 15:20:05. The R2 objects stay — those are the backup.

## A defect this run found

The first version of `restore-drill.mjs` compared both sides with one `UNION ALL` of ten `SELECT`s, which D1 rejects: `too many terms in compound SELECT [code 7500]`. It never would have shown up in `node --check` or in the gate, because it is a database limit, not a syntax error. The script now issues three queries per side, with the counts as scalar subqueries of a single `SELECT` — the shape D1 accepts. It also deletes an existing target before importing: a drill into a database that already holds data proves nothing about the dump.

## What this proves, and what it does not

**Proves:** the dump is complete and restorable; the restored database has every table, every row, the same applied migrations, and returns the same answer the gate's own reads would produce for the one real tenant.

**Does not prove the decryption.** A local run has no `ZOTERO_KEYRING` — it is a Worker secret and cannot be exported — so the AES-GCM open was never executed against the restored row. What makes it equivalent is that ciphertext, iv and key_version are byte-identical and the tenant id in the AAD is the same, so the same keyring produces the same plaintext. That is an argument from identical inputs, and it is written here as an argument rather than as a test that ran.

**Does not cover the R2 PDF objects.** They are not in D1 and are not backed up: every stored PDF is re-derivable from Zotero, and the thing that cannot be re-derived is the encrypted key, which is in the dump.

**Does not cover the keyring itself.** If the Cloudflare account and its secrets are lost together, the dump alone leaves every credential unreadable and every customer pasting their key again. Escrow is an open operator decision, named in `packages/core/docs/13-backups.md`, not a solved problem.

## Run 3 — the workflow itself, on GitHub

The first two dispatches failed on authentication (the deploy token cannot export D1 — [50644041959](https://github.com/Operator-Syn/zotero-mcp-worker/actions/runs/50644041959) and, after the message was made plain, [50644706299](https://github.com/Operator-Syn/zotero-mcp-worker/actions/runs/50644706299)). A dedicated token, `github-actions-eisora-backup` (D1 Write + Workers R2 Storage Write, minted 2026-12-20T15:51:37Z), is read as `CLOUDFLARE_BACKUP_API_TOKEN`.

Run [50647140573](https://github.com/Operator-Syn/zotero-mcp-worker/actions/runs/50647140573) at 15:58:31Z is the first one to complete:

| Step | Time | Result |
| --- | --- | --- |
| export + verify | 15:58:46 → 15:58:50 | 7,987 bytes, sha256 `92ca1b5de62a86d5063911508b6504907343b995b2024b9917ee67cba8c2c065` |
| Time Travel bookmark | 15:58:52 | captured |
| `r2 object put` × 3 | 15:58:54 → 15:58:58 | `eisora-d1-backups/d1/zotero-mcp-tenants/20261220T155846Z.{sql,sha256,bookmark}` |

That is the whole chain running unattended, from a runner with no access to this workstation, which is the only version of it that counts: the backup has to work on a day nobody is watching.

**What this does not change.** The nightly job proves a dump can be taken. It does not re-prove that a dump restores — Run 2 does that, and a drill is worth repeating whenever the schema decides to grow a table.

**Scheduled from here on.** The cron is `17 16 * * *` (00:17 Asia/Manila); the three dispatches above were manual, made to prove the job rather than assume it. A failed scheduled run notifies the repository owner, which is the only reason a nightly job is allowed to exist at all — the failure has to reach someone who is not staring at the Actions tab.
