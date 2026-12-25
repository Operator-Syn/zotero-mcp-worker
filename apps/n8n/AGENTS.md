# apps/n8n — the Ko-fi webhook email stack

A dedicated n8n stack: `kofi-001-webhook-intake` receives Ko-fi's webhook for Eisora and logs the
incoming delivery before anything else runs, then calls `kofi-010-donation-email` as a sub-workflow,
which forwards the delivery to the MCP Worker so the payment is recorded, fetches the redeem code the
Worker derived for the payment, and emails the donor a claim notice through Gmail when the Worker's
durable claim state grants the send for a qualifying pending donation (a first delivery or a retry
after a failed/missing send).
It runs on node1 beside the other compose stacks; it is not a bun workspace, not
a Worker, and not deployed by CI — the same kind of app as `apps/render`.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`,
one path per commit, keep secrets out of the repository — are owned by the root `AGENTS.md`; this
file owns what this stack enforces.

## Map

| path                                 | owns                                                                                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose.yaml`, `.env.example`       | self-hosted n8n 2.44.5 in regular mode (no queue/Redis/worker) with PostgreSQL 18; loopback port 5690                                                                                          |
| `workflows/<category>-<NNN>-<name>/` | one n8n workflow export plus its `code/`, `sql/`, `.env.example` and `README.md`; today `kofi-001-webhook-intake` (receiver, intake log) and `kofi-010-donation-email` (forward, claim, email) |
| `scripts/`                           | workflow import, export, run and status; the `@file:` marker renderer; the four checks                                                                                                         |
| `infra/nginx/`                       | the reverse-proxy block deployed on node1                                                                                                                                                      |
| `infra/postgres/`                    | the stack's own tables (`01-workflow-log.sql`) applied once on the host                                                                                                                        |
| `docs/`                              | automation and operations; index at `docs/README.md`                                                                                                                                           |
| `tests/`                             | no test runner: `scripts/workflows.sh check` and the Worker's own tests cover the contract                                                                                                     |

## Invariants

- **The Worker records the payment and mints the code; this stack forwards, fetches and emails.**
  `apps/mcp/src/kofi.ts` still verifies Ko-fi's `verification_token`, classifies the payment and is
  the mutex on `kofi_transaction_id`; it also derives the payment's redeem code statelessly from
  `KOFI_CODE_KEY` and stores only its hash (`POST /kofi/code`). The workflow forwards the form body
  unchanged (the one exception: the intake gives Ko-fi's test sample a per-press
  `kofi_transaction_id`, `kofi-test-<message_id>`, so repeated tests are not replays), treats any `outcome === 'pending'` as eligible (first delivery or Ko-fi replay) and
  asks the Worker's `POST /kofi/email/claim` for the one send before fetching the code with the
  `KOFI_CODE_TOKEN` bearer in the `Authorization` header (never in a URL) and emailing it. A granted
  claim carries an `attempt` number that settles the send through `/kofi/email/sent` or
  `/kofi/email/failed`; `sent`/`not_claimable` answer 200, `in_progress`/claim error answer 500, and
  a Gmail failure marks `failed` and answers 500 so Ko-fi retries. If the code fetch fails the email
  is still sent without the code paragraph; the classification, derivation, minting and claim-state
  rules exist once, in the Worker, never here.
- **Ko-fi's one webhook URL points at `kofi-001-webhook-intake`, and that intake logs before doing
  anything.** Ko-fi allows one per page, so the intake workflow owns `/webhook/kofi` and the Worker is
  its downstream call; do not add a second public receiver. The intake's first action after parsing
  is a `workflow_log` `intake` row carrying the payload's claimed `type`, `amount`, `currency`, the
  two subscription flags and presence booleans (never the verification token, the donor's address or
  name, the message text or the raw body), recorded BEFORE it calls `kofi-010-donation-email`: the
  Worker answers a replay with the stored row's outcome, so without that row the delivered type of a
  retried transaction id is lost. The intake decides nothing — verification, classification, code
  derivation and email state stay in the Worker — and `kofi-010-donation-email` is a sub-workflow
  that returns `{ respond: 'ok' | 'worker_failed' | 'email_retry' }` for the intake to answer Ko-fi.
- **Nothing secret lives here.** No Ko-fi token (the Worker holds `KOFI_WEBHOOK_TOKEN`), no Google
  secret in a workflow file: the `Eisora Gmail` credential stays in n8n's encrypted store. The
  shared bearer for `POST /kofi/code` (`KOFI_010_CODE_TOKEN`, equal to the Worker's
  `KOFI_CODE_TOKEN`) lives only in the host's gitignored workflow `.env` (`chmod 600`); `.env`
  files are gitignored and only `.env.example` templates with placeholders are tracked. The raw
  Ko-fi delivery carries `verification_token` and the donor's address, and the email carries a live
  redeem code, so n8n execution storage is off at every layer (`saveDataSuccessExecution` /
  `saveDataErrorExecution: none`, `saveManualExecutions` / `saveExecutionProgress: false`, compose
  save-on-success/error/manual off) and `check-workflow-layout.py` fails a workflow that re-enables
  it; diagnostics live only in `workflow_log` (see the workflow README's "Secret handling").
- **n8n runs in regular mode, not queue mode.** The 2.44.5 queue worker persists webhook execution
  data even with save-on-success none (its discardable-mode list excludes `webhook`), so a raw Ko-fi
  delivery and the code would stay in `execution_data`. Regular mode honours the save policy and,
  with `EXECUTIONS_DATA_PRUNE=false`, hard-deletes the run; `check-instance-env.py` pins the mode
  and prune flag so a later edit cannot silently bring the leak back. Do not execute the workflow
  manually in the n8n UI: manual runs soft-delete instead of hard-delete.
- **n8n 3.0 readiness is pinned, not inherited.** The settings in `compose.yaml` that 3.0 moves are
  set explicitly and checked by `scripts/check-instance-env.py`; an upgrade is a deliberate
  `N8N_VERSION` change, never a floating tag.
- **The image tag is the version.** Updating the stack is changing `N8N_VERSION` and pulling; there
  is no CI deploy. `docs/operations/01-deployment.md` carries the commands.
- **Code-node bodies live in `code/*.js`.** `workflow.json` holds `@file:` markers rendered at
  import; the repository's Biome excludes `apps/n8n/workflows` from its repo-wide pass and
  `scripts/check-js-lint.py` lints the bodies wrapped as n8n runs them.
- **Every workflow owns its logging.** n8n execution storage is off by design — the raw delivery can
  carry secrets, and the diagnostic record must not depend on n8n's retention — so every terminal
  outcome writes a row to the Postgres `workflow_log` table (`infra/postgres/01-workflow-log.sql`) through a Postgres `Log …`
  node before its `Respond …` node; the credential is `Eisora Log DB`. Rows never carry the redeem
  code, a token, or the donor's address. `scripts/check-workflow-layout.py` fails a workflow with no
  log sink or a `Respond to Webhook` node not fed by one.
- **The claim email is claimed once, with the guarantee stated honestly.** Its delivery state lives
  on the Worker's `kofi_donations` row (migration `0026`: `email_status`, `email_attempts`, lease
  `email_claimed_at`, `email_sent_at`), never in n8n staticData or execution history; a 10-minute
  lease lets a crashed `sending` claim be retried, and the attempt number guards settlement. Gmail
  has no idempotency key, so this is **at-least-once with a bounded duplicate window**, never
  exactly-once; `check-workflow-layout.py` rejects `staticData`. Details in the workflow README.
- **The Gmail credential is `operator.synaciel@gmail.com`,** the account n8n sends as. Its OAuth
  credential grants Gmail read/modify on that mailbox, so the n8n volume and `N8N_ENCRYPTION_KEY`
  are as sensitive as a mailbox login.
