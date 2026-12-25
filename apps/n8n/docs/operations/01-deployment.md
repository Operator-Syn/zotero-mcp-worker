# Deployment

Runs on node1 beside the other compose stacks, from a checkout of this repository. The stack lives
in `apps/n8n`; nothing here is deployed by CI, and the image tag in `.env` is the version.

## 1. The stack

```sh
# On node1 (the renderer's host checkout pattern: ~/work/<repo>)
git clone https://github.com/Operator-Syn/zotero-mcp-worker.git ~/work/zotero-mcp-worker
cd ~/work/zotero-mcp-worker/apps/n8n
cp .env.example .env && chmod 600 .env     # set POSTGRES_PASSWORD and N8N_ENCRYPTION_KEY
docker compose pull
docker compose up -d
docker compose ps                          # postgres healthy, n8n healthy (regular mode; no Redis/worker)
```

Ports: only `127.0.0.1:5690` is published. `ss -ltn | grep 5690` must show loopback, never
`0.0.0.0`.

`N8N_PUBLIC_URL` in `.env` is `https://eisora-n8n.yashindo.syn-forge.com`. n8n advertises it in
webhook and OAuth metadata, so a wrong value breaks both the Ko-fi webhook and the Gmail OAuth
callback.

## 2. DNS and the reverse proxy

The `*.yashindo.syn-forge.com` wildcard A record already points at node1, so
`eisora-n8n.yashindo.syn-forge.com` needs no DNS change. Install `infra/nginx/eisora-n8n.conf` as
`/etc/nginx/conf.d/eisora-n8n.conf`, run `nginx -t`, and `systemctl reload nginx`.

The block publishes **only** `POST /webhook/kofi`, rate-limited per source. The editor, the REST
API and the OAuth callback are NetBird-only; from a public address they answer 403.

## 3. The Gmail credential

One credential, type `Gmail OAuth2`, named **`Eisora Gmail`** (the workflow references it by name;
import remaps the id). It authenticates **`operator.synaciel@gmail.com`** and sends as that
address. Created in the n8n UI over NetBird:

1. In the Google Cloud project that is already published and verified, create an OAuth 2.0 Client
   ID of type "Web application" for n8n (do not reuse the sign-in client), with the redirect URI
   `https://eisora-n8n.yashindo.syn-forge.com/rest/oauth2-credential/callback`.
2. In n8n: Credentials → New → Gmail OAuth2 API → name it `Eisora Gmail`, paste the client id and
   secret, sign in as `operator.synaciel@gmail.com`.
3. The consent screen is already published and verified, so the refresh token does not carry the
   7-day Testing expiry.

The `From:` is that Gmail account and the message is sent through Gmail's own API, so DMARC aligns
to `gmail.com` — no SPF/DKIM change on `eisora.syn-forge.com` is involved and the Mailjet rail is
untouched. **The account choice has a blast radius to accept:** n8n's Gmail OAuth2 credential
grants read/modify access to that mailbox, so the `n8n_data` volume together with
`N8N_ENCRYPTION_KEY` is worth a mailbox login. Back the volume up accordingly.

## 4. The workflow and the Ko-fi webhook

The Worker must already hold the two code secrets — `KOFI_CODE_KEY` (the HMAC key the code is derived
from) and `KOFI_CODE_TOKEN` (the bearer this workflow fetches `/kofi/code` with) — from the task that
introduced `0025_donation_codes_kofi.sql`; see `apps/mcp/docs/16-kofi.md` and the Worker's
`wrangler secret list --name zotero-mcp`.

The workflow's own `.env` sits beside its `README.md` and is gitignored. Copy the template and put
the real bearer in it (`chmod 600`); `KOFI_010_CODE_TOKEN` must be the same value as the Worker's
`KOFI_CODE_TOKEN`, and never travels in a URL. An existing host `.env` must also carry the three
claim-state URLs the workflow reads (`KOFI_010_EMAIL_CLAIM_URL`, `KOFI_010_EMAIL_SENT_URL`,
`KOFI_010_EMAIL_FAILED_URL`; values in `.env.example`, all on the public Worker host):

```sh
cp workflows/kofi-010-donation-email/.env.example workflows/kofi-010-donation-email/.env
chmod 600 workflows/kofi-010-donation-email/.env   # then set KOFI_010_CODE_TOKEN
cp workflows/kofi-060-worker-record/.env.example workflows/kofi-060-worker-record/.env
chmod 600 workflows/kofi-060-worker-record/.env    # the Worker URL; no secret in it
```

The forward step moved to `kofi-060-worker-record`, so `KOFI_010_WORKER_URL` is now read from that
workflow's `.env` (the variable keeps its name; `compose.yaml` lists both files, each
`required: false`, so a missing file fails closed: the forward answers `worker_unreachable` and Ko-fi
gets `500`, never a `200`). The existing `kofi-010-donation-email/.env` is not renamed or moved; its
`KOFI_010_WORKER_URL` line is no longer read and can stay until the next edit. Recreate the `n8n`
service afterwards (`docker compose up -d n8n`) so the new `env_file` is injected.

Before the Worker that adds `/kofi/email/claim|sent|failed` deploys, apply migration `0026` to the
remote D1 from `apps/mcp` (`0026_kofi_claim_email_state.sql` is additive — the old Worker keeps
working until the new one deploys, and the new one fails every claim on the old schema):

```sh
cd apps/mcp
bunx wrangler d1 migrations list zotero-mcp-tenants --remote
bunx wrangler d1 migrations apply zotero-mcp-tenants --remote
```

Create the workflow log table once on the host and create the **`Eisora Log DB`** credential in the
n8n UI (over NetBird): Credentials → New → Postgres, host `postgres`, port `5432`, database `n8n`,
user `n8n`, password the stack `.env`'s `POSTGRES_PASSWORD`, SSL disabled. Only `kofi-090-workflow-log` and
`kofi-100-workflow-log-prune` name that credential (their Postgres nodes); import remaps the id by name.

```sh
docker compose exec -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql
```

Re-apply the same file on a host upgrading from an earlier revision so `prune_log_rows()` exists before
`kofi-100-workflow-log-prune` is armed (it is idempotent: `CREATE TABLE IF NOT EXISTS`, `CREATE OR REPLACE
FUNCTION`). The retention window is `KOFI_100_RETENTION_DAYS` (default 90, optional in the stack `.env`,
floor 7 days).

```sh
./scripts/workflows.sh check
./scripts/workflows.sh import
```

Import creates or updates all ten workflows and disarms them. Import order does not matter (it
upserts by id), but **publish order does**, because each workflow calls the ones below it by id and a
call to a workflow that is not published fails. In the n8n UI (over NetBird), confirm
`kofi-090-workflow-log`'s `Insert Log Row` names `Eisora Log DB`, `kofi-100-workflow-log-prune`'s
`Prune Old Rows` names `Eisora Log DB` and `kofi-010`'s `Send Claim Email` still names `Eisora Gmail`,
then publish/activate in this order:

1. `kofi-090-workflow-log` (the logger; every other workflow calls it)
2. `kofi-060-worker-record`, `kofi-010-donation-email` and `kofi-100-workflow-log-prune` (the shared steps and the scheduled retention job)
3. `kofi-020-tip`, `kofi-030-monthly`, `kofi-040-membership`, `kofi-050-shop-order`,
   `kofi-070-other-type` (the type workflows)
4. `kofi-001-webhook-intake` (the intake, **last**: it carries `/webhook/kofi`)

| id                                                             | workflow                      |
| -------------------------------------------------------------- | ----------------------------- |
| `eIs0rAK0fI090Wf1`                                             | `kofi-090-workflow-log`       |
| `eIs0rAK0fI100Wf1`                                             | `kofi-100-workflow-log-prune` |
| `eIs0rAK0fI060Wf1`                                             | `kofi-060-worker-record`      |
| `eIs0rAK0fI010Wf1`                                             | `kofi-010-donation-email`     |
| `eIs0rAK0fI020Wf1`, `…030Wf1`, `…040Wf1`, `…050Wf1`, `…070Wf1` | the type workflows            |
| `eIs0rAK0fI001Wf1`                                             | `kofi-001-webhook-intake`     |

`./scripts/workflows.sh status` must read `armed` for all ten. Publishing the intake last means no
delivery can reach a route whose workflow is not yet armed; during the window before it is armed the
public webhook answers `404` as it does today. An unpublished workflow later is safe too: the intake
answers Ko-fi `500` (retry) when a child or shared step is down, and a down logger loses rows only.
After any import, all ten are disarmed again: republish in the same order.

Finally set Ko-fi's webhook URL (`https://ko-fi.com/manage/webhooks`) to:

```text
https://eisora-n8n.yashindo.syn-forge.com/webhook/kofi
```

Ko-fi allows one webhook URL per page, so this replaces the Worker URL directly. The verification
token stays in the Worker's `KOFI_WEBHOOK_TOKEN` secret: `kofi-001-webhook-intake` owns this path,
logs the delivery, routes it, and `kofi-060-worker-record` passes Ko-fi's body to the Worker, which is
the one that checks it. The body is unchanged except for Ko-fi's test sample (below).

## 5. Checking a delivery

- Ko-fi's test buttons send a sample with one fixed `kofi_transaction_id`. The intake gives each
  press its own id, `kofi-test-<message_id>`, so every press is recorded as a new payment. A tip
  sample mints a real redeem code and mails it to Ko-fi's `example.com` address, so the mail bounces
  into the sending mailbox. The Worker's test rows are the ones whose id starts with `kofi-test-`.
- A real delivery writes an `intake` row with the payload's claimed `type`, `amount`, `currency`
  and subscription flags BEFORE it is routed, then the type workflow's `route` and `result` rows and the shared steps' rows, so the
  delivery is diagnosable without n8n's execution retention window:

  ```sh
  docker compose exec -T postgres psql -U n8n -d n8n -c \
    "SELECT logged_at, stage, level, outcome, kofi_transaction_id, detail, error
       FROM workflow_log ORDER BY logged_at DESC LIMIT 20;"
  ```

  A successful email is `stage = 'email', outcome = 'email_sent'` (`email_sent_without_code` with a
  `warn` level when the code fetch failed after its retry, with `codeError` in `detail`;
  `email_sent_state_unmarked` when Gmail accepted but the Worker's sent settle failed). A replay
  that finds the email already sent or the payment not claimable is `stage = 'decision'` with
  `email_already_sent`/`email_not_claimable`; `ignored:*`/`no_email` stay decision rows too. A
  claim that is `in_progress` or errors logs `email_in_progress`/`email_claim_failed`, and a Gmail
  failure logs `email_failed` with the state marked `failed` and returns `email_retry`, so the intake
  answers `500 { error: 'email_retry' }` and Ko-fi retries and can recover the unsent email. A
  malformed body is logged by `kofi-001-webhook-intake` as `stage = 'parse'` with `malformed_body`,
  and any
  Worker non-200 or network failure is `stage = 'forward', level = 'error'` with the status and body
  in `detail`. A delivery with no row at all died before a terminal node — check the n8n container
  log while it is still around. Rows never contain the redeem code, a token, or the donor's address.
- `SELECT kofi_transaction_id, outcome, claimed_at, email_status, email_attempts, email_claimed_at, email_sent_at FROM kofi_donations ORDER BY received_at DESC;`
  shows the payment and claim-email state on the remote D1, and
  `SELECT kofi_transaction_id, code_hash, redeemed_at, redeemed_tenant_id FROM donation_codes WHERE kofi_transaction_id IS NOT NULL;`
  shows the minted code row — only its hash is stored, never the plaintext the email carried. The
  donor opens `https://dash.eisora.syn-forge.com/connect/payments` (the exact `KOFI_010_DASHBOARD_URL`
  in the workflow's `.env`).
- n8n execution storage is off: the stack runs regular mode with
  `EXECUTIONS_DATA_SAVE_ON_SUCCESS/ERROR=none`, `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false` and
  `EXECUTIONS_DATA_PRUNE=false`, which makes n8n hard-delete a run instead of retaining its data;
  the workflow settings also set `saveDataSuccessExecution`/`saveDataErrorExecution: none`,
  `saveManualExecutions`/`saveExecutionProgress` false; `check-instance-env.py` pins the mode and
  flags. Hosts that ran an earlier revision can still hold old execution rows; after deploying,
  purge them once:
  `docker compose exec -T postgres psql -U n8n -d n8n -c 'DELETE FROM execution_data; DELETE FROM execution_entity;'`.
  Do not run the workflow manually in the n8n UI: manual runs take the soft-delete path, not the
  hard delete; use the webhook or purge afterwards.

## Updates and rollback

`N8N_VERSION` in `.env` is the version. To update: change the tag, `git pull`, `docker compose pull`,
`docker compose up -d`. To roll back: set the previous tag and pull again; n8n migrates its database
forward on boot, so a downgrade across a schema change is not promised — take a dump first.

## Backups

`docker compose exec postgres pg_dump -U n8n n8n` covers n8n's workflows, credentials and
executions. The credentials are encrypted with `N8N_ENCRYPTION_KEY`; a dump without that key in
`.env` cannot restore them.
