# Workflows: authoring, versioning, running

Status: ten workflows implemented, one webhook intake (`kofi-001`), five type workflows (`kofi-020`, `-030`, `-040`, `-050`, `-070`), three shared steps (`kofi-010` send, `kofi-060` record, `kofi-090` log) and the scheduled retention job (`kofi-100` prune). Written for n8n 2.44.5.
Paths here are relative to `apps/n8n`.

## Naming

`<category>-<NNN>-<descriptive-name>`, e.g. `kofi-010-donation-email`.

- **category** — what the workflow does: `kofi`, `notify`, `sync`.
- **NNN** — zero-padded priority for sort order. Numbering **restarts per category**; within a
  category the numbers are unique and express intended run order.
- **descriptive-name** — kebab-case, says what it produces rather than what it reads.

The n8n workflow name is **identical** to the directory name, so `workflows.sh run` takes the
folder name verbatim and a `$('Node')` reference, a DB row and a directory all agree. Environment
variables follow the same tag: `<CATEGORY>_<NNN>_<SETTING>` (`KOFI_010_CODE_TOKEN`), which keeps
them traceable to the directory and unique across workflows sharing one container namespace. The
one legacy name is `KOFI_010_WORKER_URL`: the forward moved to `kofi-060-worker-record`, but the
variable keeps its `010` tag so an existing host `.env` keeps working (its template is
`kofi-060-worker-record/.env.example`).

## Git is the source of truth, not the n8n volume

One directory per workflow:

```text
workflows/
  kofi-001-webhook-intake/     webhook receiver, logs first, routes by claimed type
  kofi-020-tip/ kofi-030-monthly/ kofi-040-membership/ kofi-050-shop-order/ kofi-070-other-type/
                               one workflow per type; each calls the shared steps below
  kofi-060-worker-record/      shared: forward the delivery to the Worker
  kofi-090-workflow-log/       shared: the one workflow_log writer
  kofi-100-workflow-log-prune/ scheduled: delete workflow_log rows past the retention window
  kofi-010-donation-email/     shared: claim, code, send and settle the claim email
```

Each directory holds:

```text
<workflow>/
    workflow.json     definition (source of truth)
    code/             Code-node bodies, referenced with @file:
    sql/              Postgres queries, referenced with @file:
    .env.example      committed template for this workflow's settings
    .env              local values, gitignored
    README.md         purpose, boundary, how to run
```

`workflow.json` is a fixed name so tooling can glob `workflows/*/workflow.json`. Editing in the
browser UI is fine, but export and commit afterwards, or the change exists only in a Docker volume.

```sh
./scripts/workflows.sh import              # every workflows/*/workflow.json -> n8n
./scripts/workflows.sh export              # running n8n -> each workflow directory
./scripts/workflows.sh run kofi-010-donation-email
```

Rules that keep the two sides from diverging:

- Each JSON file carries its own `id`. Without it, import creates a duplicate workflow instead of
  updating the existing one; `import` prints the database count so a duplicate is visible
  immediately.
- Never edit the same workflow in the UI and in the JSON at once. The last import wins, silently.
- Workflows call each other by workflow id, so an `id` is permanent: renaming a directory or a
  workflow never moves it, and changing an `id` orphans every caller. Import order does not matter
  (it upserts by id); publish order does (`operations/01-deployment.md`).
- Import deactivates every workflow it touches and cannot re-arm it: republish from the UI after
  an import, and check with `./scripts/workflows.sh status`.

## Workflows that call workflows

A call is an Execute Workflow node (`typeVersion` 1.4, database source, passthrough input). The rules
that make a chain of them safe, all enforced or rehearsed:

- The callee's output replaces the caller's item, so the caller re-emits what it needs from the
  source node (`$('Node').first().json`) instead of reading the call's output.
- A call that decides an answer (a child, the record step, the email step) runs with
  `onError: continueRegularOutput` and the very next node treats a missing `respond` as failure, so a
  crashing, unpublished or missing callee ends in a `500` to Ko-fi, never a `200`.
- A call to the logger, `kofi-090-workflow-log`, runs with the same `onError`, and nothing after it
  reads its result, so a failed or unpublished logger loses a row and changes nothing else.
  `check-workflow-layout.py` requires that `onError` on every log call.
- A log row is built by a `Row …` Code node that feeds the call, so the secret-field scan reads the
  one place a secret could enter a row. The row names the CALLER as `workflow`.

## Code lives in files, not in the JSON

A JSON string cannot contain a real newline, so a Code node body in `workflow.json` becomes one
escaped line with `\n` throughout. So the manifest holds a marker and the code sits beside it:

```text
workflows/kofi-001-webhook-intake/
  workflow.json            "jsCode": "@file:code/parse-delivery.js"
  code/parse-delivery.js      the node body, readable
```

| command                                   | what it does                                       |
| ----------------------------------------- | -------------------------------------------------- |
| `./scripts/workflow_files.py build <dir>` | render markers into JSON (stdout, or `--out file`) |
| `./scripts/workflow_files.py split <dir>` | extract code/SQL strings into `code/` and `sql/`   |

`import` builds first and imports the rendered file, so **n8n only ever receives generated JSON**;
`export` splits whatever came back, so a UI edit lands in the code files rather than in an escaped
line. The reference checker expands markers too, which is how `$('Node Name')` typos inside
`code/*.js` are still caught before import.

## Every workflow logs through the shared logger (SOP)

n8n's own execution storage is off by design, not a diagnostic record: the raw Ko-fi delivery
carries `verification_token` and the donor's address and the rendered email carries a live redeem
code, so saving it is a liability, and `console.error` only reaches container logs that rotate away.
So **every workflow writes its terminal rows to the stack's Postgres `workflow_log` table by calling
`kofi-090-workflow-log`**, and every new workflow follows this before its first import:

- **One table, one insert, one credential.** `kofi-090-workflow-log` owns the only
  `workflow_log` insert (`workflow_log-insert.sql`); no other workflow declares a Postgres log node.
  `infra/postgres/01-workflow-log.sql` creates the table (applied once per host: `docker compose exec
  -T postgres psql -U n8n -d n8n < infra/postgres/01-workflow-log.sql`). The n8n credential is
  **`Eisora Log DB`** (type Postgres, host `postgres`, port `5432`, database `n8n`, user `n8n`,
  password `POSTGRES_PASSWORD` from the stack `.env`), created once in the UI over NetBird; the
  shared workflow references it by name and import remaps the id. Never drop, rename or add secret
  columns to the table.
- **One row per terminal outcome, before the response.** Each branch ends in a call to
  `kofi-090-workflow-log` fed by a `Row <What>` Code node that builds the nine values, and its
  `Respond …` node takes input only from that call. Branches to log: malformed input, downstream
  rejection/failure (status + body/detail), skipped/ignored/replay, action sent, action failed (via
  the provider node's error output). A scheduled or outbound workflow with no webhook response still
  ends every branch at a logging call. A webhook receiver that hands its delivery to a sub-workflow
  writes its intake row BEFORE the handoff call and a `handoff` row after the child returns; the
  child ends every branch at a `Result …` Code node returning the answer the receiver relays, so
  every branch still ends with its log row and the receiver stays the only node that answers Ko-fi.
- **Payload goes in the row object, not string interpolation.** The caller's `Row …` node sets all
  nine values, with `?? null` on every optional slot so none shifts; the shared logger passes that
  array into the insert (`$8::jsonb`). Log the diagnostic facts — HTTP status, Worker/service body,
  `created`, amount, provider message id, attempt counts, error message — in `detail` and `error`.
- **Shape of a row.** `workflow` = directory name; `stage` = pipeline step in lowercase
  (`parse`, `intake`, `handoff`, `forward`, `decision`, `email`, …); `level` = `info` | `warn` |
  `error`; `outcome` = a short machine string (`webhook_received`, `handed_off`, `handoff_retry`,
  `email_sent`, `email_sent_without_code`, `email_sent_state_unmarked`, `email_already_sent`,
  `email_not_claimable`, `email_in_progress`, `email_claim_failed`, `email_failed`,
  `worker_http_401`, `malformed_body`, `ignored:type`); `kofi_transaction_id` and
  `message_id` are the payment workflow's correlation keys — other workflows leave them null and
  put their own ids in `detail`.
- **Never log secrets or the donor's address/name.** No redeem code, bearer token, password, API
  key, full recipient email or person name. Log `codeStatus`/`codeError`, `emailPresent: boolean`,
  and error messages instead; a log that leaks a secret becomes a second incident.
- **A log failure must not break the workflow.** Every call to `kofi-090-workflow-log` sets
  `onError: continueRegularOutput` and nothing after it reads its result; a provider node whose
  failure must be visible (Gmail, HTTP) uses `continueErrorOutput` and routes its error output to a
  logging call. Most branches still answer `200`; the claim-email path deliberately answers a
  retryable `500` when the Worker's claim state is `in_progress` or errors, or when Gmail fails after
  marking the claim `failed`, so Ko-fi retries can recover the unsent mail. A delivery with **no row**
  means the execution died before a terminal log call — never read silence as success.
- **Execution storage stays off, and regular mode is what makes it true.** Queue-mode n8n 2.44.5
  persists webhook execution data despite save-off; the stack runs `EXECUTIONS_MODE=regular` with
  `EXECUTIONS_DATA_PRUNE=false` (hard delete at completion), `EXECUTIONS_DATA_SAVE_ON_SUCCESS/ERROR=none`,
  `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false`, and the workflow's `settings` set
  `saveDataSuccessExecution`/`saveDataErrorExecution` to `none` and
  `saveManualExecutions`/`saveExecutionProgress` to false. `check-instance-env.py` pins the mode and
  flags; `check-workflow-layout.py` fails a workflow whose Row code reads `verification_token`,
  `from_name`, or a bare `code`. `workflow_log` is the only record: read it in Postgres, not the n8n
  UI, and never add the raw webhook body to a log row.
- **`check-workflow-layout.py` enforces it:** a workflow with no logging call through
  `kofi-090-workflow-log`, any other workflow owning a `workflow_log` insert, a `Respond to Webhook`
  node not fed by a logging call, a logging call without `onError: continueRegularOutput`, execution
  storage not pinned off, a Row node reading a secret field, n8n `staticData`, or a Gmail workflow
  missing the three `KOFI_010_EMAIL_*` env references/definitions fails the gate.
- **`workflow_log` has a time bound.** `kofi-100-workflow-log-prune` runs daily at 03:17 UTC and deletes
  rows older than `KOFI_100_RETENTION_DAYS` (default 90; the 7-day floor is enforced by
  `check-instance-env.py`, `prepare-prune.js` and `prune_log_rows()`'s `greatest(..., 7)`), logging its
  `prune` outcome through the shared logger like every other workflow.

## The claim email's durable state belongs to the Worker, not n8n

The Ko-fi claim email is the one recovery-sensitive branch. n8n remains stateless: it acts on any
`outcome === 'pending'` (first delivery or replay), asks `POST /kofi/email/claim` before fetching the
code and sending, and settles through `/kofi/email/sent` or `/kofi/email/failed`, all authenticated
by the existing `KOFI_CODE_TOKEN` bearer in `Authorization`. The Worker's `kofi_donations` row
(migration `0026`) holds `email_status`, `email_attempts`, a 10-minute lease `email_claimed_at` and
`email_sent_at`, keyed by `kofi_transaction_id`; the claim is one guarded UPDATE and the attempt
number guards settlement. `sent`/`not_claimable` return `{ respond: 'ok' }`, `in_progress`/claim
errors return `{ respond: 'email_retry' }` and a Gmail failure marks `failed` and returns the same,
so the intake answers `500`/`200` accordingly and Ko-fi's retry can claim the unsent mail again.
Gmail has no idempotency key, so the guarantee is at-least-once with a bounded duplicate window
(a crash after Gmail accepts but before `/kofi/email/sent`, or an unmarked sent state), never
exactly-once. The state row never holds the code, a token or the donor address. Full node/term
vocabulary is in the workflow README and `apps/mcp/docs/16-kofi.md`.

## Workflow configuration belongs to the workflow

The root `.env` configures the **stack**: images, ports, secrets, timezone. A
workflow's own settings live next to it and reach the container through Compose's `env_file`,
declared once as an anchor and applied to the n8n service. Name variables
`<CATEGORY>_<NNN>_<SETTING>`: all injected files share one container namespace. A workflow's own
`.env` is gitignored and may carry a shared secret such as `KOFI_010_CODE_TOKEN`; only its
`.env.example` with a placeholder is tracked.

## Checks before import

`./scripts/workflows.sh check` runs four gates, all cheap, all about failures invisible at runtime:

- `check-instance-env.py` — the pinned n8n settings have not drifted and are workable;
- `check-workflow-refs.py` — every `$('Name')` resolves, connections point at real nodes and real
  outputs, and a workflow has an `id`;
- `check-workflow-layout.py` — every workflow has a README, an `.env.example` when it reads env,
  defines every `$env.NAME`, names every credential it declares, logs through
  `kofi-090-workflow-log` with `onError` (the shared logger is the only `workflow_log` insert),
  sends no `Respond to Webhook` without a logging call before it, sets execution storage off, bans
  `staticData` and Row-code secret fields, and gives a Gmail workflow the three `KOFI_010_EMAIL_*`
  URLs;
- `check-js-lint.py` — Biome (the repository root's config and binary) on the Code-node bodies as
  n8n runs them (wrapped, so top-level `return` and `await` parse). The root `biome.json` excludes
  `apps/n8n/workflows`: the raw files do not parse outside n8n's wrapper, and this check is the gate.

`import` runs all four and refuses on any failure.

## Why commands run in a throwaway container

`n8n execute` and `n8n import:workflow` cannot run inside the live `n8n` service: the task broker
already holds port 5679, so the CLI exits with "port already in use". The helper script starts a
one-off container on the same volumes and network instead, with `N8N_RUNNERS_ENABLED=false`.
