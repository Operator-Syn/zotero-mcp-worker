# kofi-090-workflow-log

The one shared logger. Every other Ko-fi workflow calls it to write a row to `workflow_log`; none
of them owns a Postgres node or a copy of the insert. It has no trigger of its own: it starts when
another workflow executes it.

## Why it exists

n8n execution storage is off by design (the raw delivery carries a verification token and the
donor's address), so `workflow_log` is the only record of what a delivery did. With ten workflows in
the stack relying on it, one copy of the insert and one credential beat ten. A change to the table touches
this workflow and `infra/postgres/01-workflow-log.sql`, nothing else.

## Contract

`When Executed by Another Workflow` (passthrough) receives one item, the **row**, built by the
caller in a `Row …` Code node:

| field | column | note |
|---|---|---|
| `workflow` | `workflow` | the CALLER's own workflow name, so the log still says who wrote the row |
| `executionId` | `execution_id` | the caller's `$execution.id` |
| `stage`, `level` | `stage`, `level` | `level` defaults to `info` |
| `kofiTransactionId`, `messageId` | `kofi_transaction_id`, `message_id` | the correlation keys |
| `outcome`, `detail`, `error` | `outcome`, `detail` (jsonb), `error` | `detail` is an object |

`Insert Log Row` runs `sql/workflow-log-insert.sql` with nine parameters (never SQL interpolation);
`Result Logged` returns `{ logged: true }`.

**A failed logger must never change the answer.** `Insert Log Row` has `onError:
continueRegularOutput`, and every caller's call node does too, so a missing, unpublished or crashing
logger loses the row and nothing else: Ko-fi gets the same status it would have got. The call's
output replaces the caller's current item, so a caller that needs the item afterwards re-emits it
from its source node (`$('Node').first().json`) rather than reading the call's output.
`check-workflow-layout.py` fails a caller whose log call lacks that `onError`.

**Never logged:** the verification token, the donor's name or address, the message text, a redeem
code. The logger inserts whatever it is given; the callers' `Row …` bodies are where those fields
would have to be read, and `check-workflow-layout.py` scans those bodies for `verification_token`,
`from_name` and a bare `code`. Log `codeStatus`/`codeError` and presence booleans instead.

## Prerequisites

| credential | type | used by |
|---|---|---|
| `Eisora Log DB` | `postgres` | `Insert Log Row` |

Create it once in the n8n UI over NetBird (host `postgres`, port `5432`, database `n8n`, user `n8n`,
password `POSTGRES_PASSWORD` from the stack `.env`) and apply `infra/postgres/01-workflow-log.sql`
on the host before the first delivery. The workflow reads no environment variables, so it has no
`.env.example`.

## Running it

Import and publish it **first**: every other workflow calls it by id, `eIs0rAK0fI090Wf1`.
`./scripts/workflows.sh import`, republish, `./scripts/workflows.sh status`. The id is also pinned
in `scripts/check-workflow-layout.py`.
