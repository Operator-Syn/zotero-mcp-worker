# apps/n8n — the Ko-fi webhook email stack

A dedicated n8n stack: it receives Ko-fi's webhook for Eisora, forwards each delivery to the MCP
Worker so the payment is recorded, and emails the donor a claim notice through Gmail when the
Worker says the delivery created a new qualifying donation. It runs on node1 beside the other
compose stacks; it is not a bun workspace, not a Worker, and not deployed by CI — the same kind of
app as `apps/render`.

Shared rules — take your own worktree before you write, claim your paths in `.work/<task>/STATE.md`,
one path per commit, keep secrets out of the repository — are owned by the root `AGENTS.md`; this
file owns what this stack enforces.

## Map

| path                                 | owns                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `compose.yaml`, `.env.example`       | self-hosted n8n 2.44.5 in queue mode with PostgreSQL 18, Redis and one worker; loopback port 5690 |
| `workflows/<category>-<NNN>-<name>/` | one n8n workflow export plus its `code/` files, `.env.example` and `README.md`                    |
| `scripts/`                           | workflow import, export, run and status; the `@file:` marker renderer; the four checks            |
| `infra/nginx/`                       | the reverse-proxy block deployed on node1                                                         |
| `docs/`                              | automation and operations; index at `docs/README.md`                                              |
| `tests/`                             | no test runner: `scripts/workflows.sh check` and the Worker's own tests cover the contract        |

## Invariants

- **The Worker records the payment; this stack forwards and emails.** `apps/mcp/src/kofi.ts` still
  verifies Ko-fi's `verification_token`, classifies the payment and is the mutex on
  `kofi_transaction_id`. The workflow forwards the form body unchanged and acts on the Worker's
  answer (`created === true && outcome === 'pending'`), so the classification rules exist once, in
  the Worker. A change to those rules belongs in `apps/mcp`, never repeated here.
- **Ko-fi's one webhook URL points at this stack.** Ko-fi allows one per page, so the workflow is
  the receiver and the Worker is its downstream call; do not add a second public receiver.
- **Nothing secret lives here.** No Ko-fi token (the Worker holds `KOFI_WEBHOOK_TOKEN`), no Google
  secret in a workflow file: the `Eisora Gmail` credential stays in n8n's encrypted store. `.env`
  files are gitignored; only `.env.example` templates are tracked.
- **n8n 3.0 readiness is pinned, not inherited.** The settings in `compose.yaml` that 3.0 moves are
  set explicitly and checked by `scripts/check-instance-env.py`; an upgrade is a deliberate
  `N8N_VERSION` change, never a floating tag.
- **The image tag is the version.** Updating the stack is changing `N8N_VERSION` and pulling; there
  is no CI deploy. `docs/operations/01-deployment.md` carries the commands.
- **Code-node bodies live in `code/*.js`.** `workflow.json` holds `@file:` markers rendered at
  import; the repository's Biome excludes `apps/n8n/workflows` from its repo-wide pass and
  `scripts/check-js-lint.py` lints the bodies wrapped as n8n runs them.
- **The Gmail credential is `operator.synaciel@gmail.com`,** the account n8n sends as. Its OAuth
  credential grants Gmail read/modify on that mailbox, so the n8n volume and `N8N_ENCRYPTION_KEY`
  are as sensitive as a mailbox login.
